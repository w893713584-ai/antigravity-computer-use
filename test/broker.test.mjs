import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { getEventListeners } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  BROKER_INFO_PATH,
  OPEN_COMPUTER_USE_BIN,
  PROJECT_ROOT,
  RUNTIME_FINGERPRINT_FILES,
  SIDECAR_PILL_MARKDOWN,
  UI_HTML_PATH,
  computeRuntimeFingerprint,
} from "../src/constants.mjs";
import { ComputerUseBrokerServer } from "../src/broker-sidecar.mjs";
import { BrokerRpcClient } from "../src/broker-client.mjs";
import { getStaticFallbackTools } from "../src/mcp-server.mjs";
import { NativeComputerUsePeer } from "../src/native-peer.mjs";
import { parseAppsList, extractResultText } from "../src/background-policy.mjs";

const HAS_LIVE_OCU_BIN =
  path.isAbsolute(OPEN_COMPUTER_USE_BIN) && existsSync(OPEN_COMPUTER_USE_BIN);

const fixtureProcessIdentity = async (pid) => ({ alive: true, pid, processToken: `${pid}:fixture` });

function createSingleWindowMockBridge({
  wid = 31327,
  x = 0, y = 0,
  title = "剪映专业版",
  width = 1280,
  height = 803,
  accessibility = true,
} = {}) {
  return {
    enabled: true,
    async checkPermissions() {
      return { accessibility, screenRecording: true };
    },
    async getFocusedWindowInfo() {
      return {
        wid,
        title,
        windowBounds: { x, y, w: width, h: height },
        windowIds: [wid],
      };
    },
    async close() {},
  };
}

test("Broker HTTP token auth, pause brake, Raise interception, and live non-activating frame capture", async (t) => {
  if (!HAS_LIVE_OCU_BIN) {
    t.skip("Live desktop E2E requires an installed open-computer-use binary");
    return;
  }
  const sock = `/tmp/agy-cua-test-${process.pid}.sock`;
  const token = "test-secret-token";
  const broker = new ComputerUseBrokerServer({
    webPort: 0,
    uiToken: token,
    socketPath: sock,
  });

  const { webPort } = await broker.start();
  const client = new BrokerRpcClient({ socketPath: sock });

  try {
    // 1. Unauthorized HTTP request without token must return 401
    const unauth = await fetch(`http://127.0.0.1:${webPort}/api/state`);
    assert.equal(unauth.status, 401);

    // 2. Authorized HTML & state must return 200
    const pageRes = await fetch(`http://127.0.0.1:${webPort}/?token=${token}`);
    assert.equal(pageRes.status, 200);
    const html = await pageRes.text();
    assert.match(html, /Computer Use 侧面小窗/);

    // 3. Check frontmost app BEFORE background observation
    const listBefore = await client.request("tools/call", {
      name: "list_apps",
      arguments: {},
      source: "ai",
    });
    const appsBefore = parseAppsList(extractResultText(listBefore));
    const frontmostBefore = appsBefore.find((a) => a.isFrontmost)?.bundleId;
    const backgroundTarget = appsBefore.find((a) => a.isRunning && !a.isFrontmost);

    assert.ok(backgroundTarget, "Expected at least one non-frontmost running app on desktop");

    // 4. Observe background app via broker — must NOT change frontmost app AND must populate JPEG frame (when desktop is unlocked)
    const stateRes = await client.request("tools/call", {
      name: "get_app_state",
      arguments: { app: backgroundTarget.bundleId, max_tree_nodes: 40 },
      source: "ai",
    });
    const stateText = extractResultText(stateRes);
    const isDesktopLocked = stateRes.isError && /锁屏|locked/iu.test(stateText);
    if (!isDesktopLocked) {
      assert.equal(stateRes.isError, false, stateText);
    }

    const listAfter = await client.request("tools/call", {
      name: "list_apps",
      arguments: {},
      source: "ai",
    });
    const frontmostAfter = parseAppsList(extractResultText(listAfter)).find((a) => a.isFrontmost)?.bundleId;
    assert.equal(
      frontmostAfter,
      frontmostBefore,
      "Background get_app_state must NEVER steal focus or change frontmost app!"
    );

    // 5. Verify Mini-Window /api/frame.jpg serves valid JPEG bytes & parsed dimensions when desktop is unlocked
    if (!isDesktopLocked) {
      const frameRes = await fetch(`http://127.0.0.1:${webPort}/api/frame.jpg?token=${token}`);
      assert.equal(frameRes.status, 200);
      const frameBuf = Buffer.from(await frameRes.arrayBuffer());
      assert.ok(frameBuf.length > 500, `Expected non-trivial JPEG frame, got ${frameBuf.length}B`);
      assert.equal(frameBuf[0], 0xff);
      assert.equal(frameBuf[1], 0xd8);

      const liveStateRes = await fetch(`http://127.0.0.1:${webPort}/api/state?token=${token}`);
      const liveState = await liveStateRes.json();
      assert.ok(liveState.frameWidth > 50 && liveState.frameHeight > 50, `Expected parsed dimensions, got ${liveState.frameWidth}x${liveState.frameHeight}`);
    }

    // 6. Verify AI `Raise` secondary action is intercepted without raising the window
    const raiseRes = await client.request("tools/call", {
      name: "perform_secondary_action",
      arguments: { app: backgroundTarget.bundleId, element_index: "0", action: "Raise" },
      source: "ai",
    });
    assert.match(extractResultText(raiseRes), /Skipped Raise/);

    // 7. Verify Pause safety brake blocks AI mutating actions while allowing UI resume
    await fetch(`http://127.0.0.1:${webPort}/api/settings`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Sidecar-Token": token },
      body: JSON.stringify({ paused: true }),
    });
    const blockedClick = await client.request("tools/call", {
      name: "press_key",
      arguments: { app: backgroundTarget.bundleId, key: "Escape" },
      source: "ai",
    });
    assert.equal(blockedClick.isError, true);
    assert.match(extractResultText(blockedClick), /暂停/);
  } finally {
    await client.close();
    await broker.close();
  }
});

test("Both stdio MCP servers (mcp-server.mjs & mcp-repl-server.mjs) initialize and execute against broker", async () => {
  const sock = `/tmp/agy-cua-mcp-${process.pid}.sock`;
  const ciFallbackPeer = {
    async listTools() {
      return {
        tools: [
          { name: "list_apps", description: "List desktop apps", inputSchema: { type: "object", properties: {} } },
          { name: "get_app_state", description: "Get app state", inputSchema: { type: "object", properties: { app: { type: "string" } } } },
        ],
      };
    },
    async callTool(name) {
      if (name === "list_apps") {
        return {
          isError: false,
          content: [{ type: "text", text: "Finder — com.apple.finder [running, frontmost]\nTextEdit — com.apple.TextEdit [running]" }],
        };
      }
      return { isError: false, content: [{ type: "text", text: "ok" }] };
    },
    close() {},
  };
  const broker = new ComputerUseBrokerServer({
    webPort: 0,
    socketPath: sock,
    ...(HAS_LIVE_OCU_BIN ? {} : { actionPeer: ciFallbackPeer, streamPeer: ciFallbackPeer }),
  });
  await broker.start();

  async function runMcpRoundtrip(scriptRelPath, toolCallParams) {
    const child = spawn(process.execPath, [path.join(PROJECT_ROOT, scriptRelPath)], {
      env: { ...process.env, AGY_CUA_BROKER_SOCK: sock },
      stdio: ["pipe", "pipe", "pipe"],
    });
    child.stdout.setEncoding("utf8");
    let buf = "";
    const responses = new Map();
    child.stdout.on("data", (d) => {
      buf += d;
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) {
          const m = JSON.parse(line);
          if (m.id !== undefined) responses.set(m.id, m);
        }
      }
    });
    const sendRpc = (id, method, params = {}) =>
      new Promise((resolve) => {
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
        const iv = setInterval(() => {
          if (responses.has(id)) {
            clearInterval(iv);
            resolve(responses.get(id));
          }
        }, 20);
      });

    try {
      const init = await sendRpc(1, "initialize", { protocolVersion: "2025-06-18" });
      assert.ok(init.result?.serverInfo?.name);
      const list = await sendRpc(2, "tools/list", {});
      assert.ok(Array.isArray(list.result?.tools) && list.result.tools.length >= 2);
      assert.ok(
        list.result.tools.some((t) => String(t.description || "").includes(SIDECAR_PILL_MARKDOWN)),
        `Expected ${scriptRelPath} tools/list to surface ${SIDECAR_PILL_MARKDOWN}`
      );
      const call1 = await sendRpc(3, "tools/call", toolCallParams);
      assert.equal(call1.result?.isError, false, JSON.stringify(call1));
      assert.ok(
        extractResultText(call1.result).includes(SIDECAR_PILL_MARKDOWN),
        `Expected first tools/call in ${scriptRelPath} to include one-time ${SIDECAR_PILL_MARKDOWN} hint`
      );
      const call2 = await sendRpc(4, "tools/call", toolCallParams);
      assert.equal(call2.result?.isError, false, JSON.stringify(call2));
      assert.equal(
        extractResultText(call2.result).includes(SIDECAR_PILL_MARKDOWN),
        false,
        `Expected second tools/call in ${scriptRelPath} not to repeat ${SIDECAR_PILL_MARKDOWN} hint`
      );
    } finally {
      child.kill("SIGTERM");
    }
  }

  try {
    await runMcpRoundtrip("src/mcp-server.mjs", {
      name: "list_apps",
      arguments: {},
    });
    await runMcpRoundtrip("src/mcp-repl-server.mjs", {
      name: "js",
      arguments: { code: "var apps = await cua.listApps({ emit: false }); nodeRepl.write(apps.length);" },
    });
  } finally {
    await broker.close();
  }
});

test("Stream loop stops and detaches instead of auto-relaunching when user quits the target app", async () => {
  const sock = `/tmp/agy-cua-quit-${process.pid}.sock`;
  const dummyProc = spawn(process.execPath, ["-e", "setInterval(() => {}, 10000)"], {
    stdio: "ignore",
  });
  let appAlive = true;
  let relaunchCount = 0;

  // Minimal 1x1 JPEG bytes
  const tinyJpg = Buffer.from([
    0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x01, 0x00, 0x01, 0x01, 0x01, 0x11, 0x00, 0xff, 0xd9,
  ]).toString("base64");

  const makePeer = () => ({
    async listTools() {
      return { tools: [{ name: "list_apps" }, { name: "get_app_state" }] };
    },
    async callTool(name) {
      if (name === "list_apps") {
        const line = appAlive
          ? "Gemini — com.google.GeminiMacOS [running, last-used=2026-11-11, uses=50]"
          : "Gemini — com.google.GeminiMacOS [last-used=2026-11-11, uses=50]";
        return { isError: false, content: [{ type: "text", text: line }] };
      }
      if (name === "get_app_state") {
        // Real OpenComputerUse launches closed apps via NSWorkspace.openApplication when get_app_state is called!
        if (!appAlive) {
          relaunchCount += 1;
          appAlive = true;
        }
        return {
          isError: false,
          content: [
            {
              type: "text",
              text: `App=com.google.GeminiMacOS (pid ${dummyProc.pid})\nWindow: "Gemini", App: Gemini.`,
            },
            { type: "image", mimeType: "image/jpeg", data: tinyJpg },
          ],
        };
      }
      return { isError: false, content: [{ type: "text", text: "ok" }] };
    },
    close() {},
  });

  const broker = new ComputerUseBrokerServer({
    webPort: 0,
    uiToken: "quit-test-token",
    socketPath: sock,
    actionPeer: makePeer(),
    streamPeer: makePeer(),
  });
  const { webPort } = await broker.start();
  const client = new BrokerRpcClient({ socketPath: sock });
  const sseAbort = new AbortController();

  try {
    // 1. AI observes Gemini -> sets activeApp & pid
    await client.request("tools/call", {
      name: "get_app_state",
      arguments: { app: "com.google.GeminiMacOS" },
      source: "ai",
    });

    // 2. Aux Pane connects to /api/events -> starts live stream polling loop
    const sseRes = await fetch(`http://127.0.0.1:${webPort}/api/events?token=quit-test-token`, {
      signal: sseAbort.signal,
    });
    assert.equal(sseRes.status, 200);
    await new Promise((r) => setTimeout(r, 180));

    // 3. User quits Gemini (Cmd+Q): process exits
    await new Promise((resolve) => {
      dummyProc.once("exit", () => {
        appAlive = false;
        resolve();
      });
      dummyProc.kill("SIGKILL");
    });

    // 4. Wait past several stream intervals (active stream interval is 110ms)
    await new Promise((r) => setTimeout(r, 450));

    assert.equal(
      relaunchCount,
      0,
      `Expected 0 auto-relaunches after quitting app, but stream loop triggered ${relaunchCount} relaunch(es)`
    );

    const stateAfterQuit = await (
      await fetch(`http://127.0.0.1:${webPort}/api/state?token=quit-test-token`)
    ).json();
    assert.equal(stateAfterQuit.activeApp, null, "Expected activeApp to detach after app quit");
    assert.equal(stateAfterQuit.hasFrame, false, "Expected stale frame to clear after app quit");
  } finally {
    sseAbort.abort();
    try {
      dummyProc.kill("SIGKILL");
    } catch {}
    await client.close();
    await broker.close();
  }
});

test("Socket disconnect resilience, fast broker.close() with connected clients, and BROKER_INFO_PATH isolation", async () => {
  const sock = `/tmp/agy-cua-sock-${process.pid}.sock`;
  let infoBefore = null;
  try {
    infoBefore = readFileSync(BROKER_INFO_PATH, "utf8");
  } catch {}

  const fakePeer = {
    async listTools() {
      return { tools: [{ name: "list_apps" }] };
    },
    async callTool() {
      await new Promise((r) => setTimeout(r, 80));
      return { isError: false, content: [{ type: "text", text: "Finder — com.apple.finder [running]" }] };
    },
    close() {},
  };

  const broker = new ComputerUseBrokerServer({
    webPort: 0,
    uiToken: "sock-token",
    socketPath: sock,
    actionPeer: fakePeer,
    streamPeer: fakePeer,
  });
  await broker.start();

  // Test broker must NOT clobber production ~/.config/ocu/agy-cua-sidecar.json
  if (infoBefore) {
    const infoNow = readFileSync(BROKER_INFO_PATH, "utf8");
    assert.equal(infoNow, infoBefore, "Test broker must not overwrite production BROKER_INFO_PATH");
  }

  // Abrupt socket reset while RPC reply is in flight must not throw unhandled socket error
  const rawConn = net.createConnection(sock);
  await new Promise((resolve) => rawConn.once("connect", resolve));
  rawConn.write('{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"list_apps"}}\n');
  rawConn.destroy();
  await new Promise((r) => setTimeout(r, 120));

  // Persistent BrokerRpcClient connected -> broker.close() must finish in <400ms without hanging!
  const persistentClient = new BrokerRpcClient({ socketPath: sock });
  const ping = await persistentClient.request("ping", {});
  assert.equal(ping.ok, true);

  const closeResult = await Promise.race([
    broker.close().then(() => "closed"),
    new Promise((r) => setTimeout(() => r("hung"), 450)),
  ]);
  assert.equal(closeResult, "closed", "broker.close() hung while persistent RPC client was connected");
  await persistentClient.close();
});

test("Mini-Window click-after-scroll preserves AX indexes and screenshot geometry, AXRaise is blocked, and stale PID never relaunches switched app", async () => {
  const sock = `/tmp/agy-cua-interact-${process.pid}.sock`;
  const token = "interact-token";
  const appAPid = process.pid; // alive PID
  let appBRunning = true;
  let appBRelaunched = 0;

  const tinyJpg = Buffer.from([
    0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x03, 0x20, 0x05, 0x00, 0x01, 0x01, 0x11, 0x00, 0xff, 0xd9,
  ]).toString("base64"); // 1280x800 JPEG

  // Strict simulation of OpenComputerUse's snapshot state machine on actionPeer
  let actionHasAx = false;
  let actionHasScreenshot = false;
  let includeAxFalseCallsOnActionPeer = 0;
  const clickedCoords = [];

  const actionPeer = {
    async listTools() {
      return { tools: [] };
    },
    async callTool(name, args = {}) {
      if (name === "list_apps") {
        const lines = ["AppA — com.example.AppA [running]"];
        if (appBRunning) lines.push("AppB — com.example.AppB [running]");
        return { isError: false, content: [{ type: "text", text: lines.join("\n") }] };
      }
      if (name === "get_app_state") {
        if (args.app === "com.example.AppB" && !appBRunning) {
          appBRelaunched += 1;
          appBRunning = true;
        }
        if (args.include_ax === false) {
          includeAxFalseCallsOnActionPeer += 1;
          actionHasAx = false;
        } else {
          actionHasAx = true;
        }
        actionHasScreenshot = args.include_screenshot !== false;
        const pidLine =
          args.app === "com.example.AppA"
            ? `App=com.example.AppA (pid ${appAPid})\nWindow: "WinA", App: AppA.\n0 标准窗口 WinA`
            : `Window: "WinB", App: AppB.\n0 标准窗口 WinB`; // simulate omitted pid line on AppB
        const content = [{ type: "text", text: pidLine }];
        if (actionHasScreenshot) {
          content.push({ type: "image", mimeType: "image/jpeg", data: tinyJpg });
        }
        return { isError: false, content };
      }
      if (name === "scroll") {
        if (!actionHasAx) {
          return { isError: true, content: [{ type: "text", text: "Element 0 not found; read AX again" }] };
        }
        return { isError: false, content: [{ type: "text", text: "ok" }] };
      }
      if (name === "click") {
        if (args.x !== undefined && !actionHasScreenshot) {
          return {
            isError: true,
            content: [{ type: "text", text: "Screenshot omitted by include_screenshot=false; coordinate input requires a delivered screenshot" }],
          };
        }
        clickedCoords.push({ x: args.x, y: args.y });
        return { isError: false, content: [{ type: "text", text: "ok" }] };
      }
      if (name === "press_key") {
        if (args.key === "cmd+q") {
          appBRunning = false;
        }
        return { isError: false, content: [{ type: "text", text: "ok" }] };
      }
      if (name === "perform_secondary_action") {
        return { isError: false, content: [{ type: "text", text: "performed secondary" }] };
      }
      return { isError: false, content: [{ type: "text", text: "ok" }] };
    },
    close() {},
  };

  const streamPeer = {
    async callTool(name, args = {}) {
      if (name === "list_apps") return actionPeer.callTool("list_apps", args);
      if (name === "get_app_state") {
        if (args.app === "com.example.AppB" && !appBRunning) {
          appBRelaunched += 1;
        }
        return {
          isError: false,
          content: [
            { type: "text", text: `Window: "Win", App: ${args.app}.` },
            { type: "image", mimeType: "image/jpeg", data: tinyJpg },
          ],
        };
      }
      return { isError: false, content: [{ type: "text", text: "ok" }] };
    },
    close() {},
  };

  const broker = new ComputerUseBrokerServer({
    webPort: 0,
    uiToken: token,
    socketPath: sock,
    actionPeer,
    streamPeer,
    axBridge: createSingleWindowMockBridge({
      wid: 901,
      title: "WinA",
      width: 1280,
      height: 800,
      accessibility: false,
    }),
    permissionsFn: async () => ({ platform: "darwin", accessibility: false, screenRecording: true }),
  });
  const { webPort } = await broker.start();
  const client = new BrokerRpcClient({ socketPath: sock });

  try {
    // 1. Observe AppA (sets pid = appAPid)
    await client.request("tools/call", {
      name: "get_app_state",
      arguments: { app: "com.example.AppA" },
      source: "ai",
    });

    // 2. Scroll succeeds; the window-bound click is blocked without trusted JXA.
    const scrollRes = await (
      await fetch(`http://127.0.0.1:${webPort}/api/interact`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Sidecar-Token": token },
        body: JSON.stringify({ app: "com.example.AppA", kind: "scroll", direction: "down", pages: 0.4 }),
      })
    ).json();
    assert.equal(scrollRes.ok, true, JSON.stringify(scrollRes));

    const clickRes = await (
      await fetch(`http://127.0.0.1:${webPort}/api/interact`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Sidecar-Token": token },
        body: JSON.stringify({ app: "com.example.AppA", kind: "click", normX: 0.5, normY: 0.25 }),
      })
    ).json();
    assert.equal(clickRes.ok, false, JSON.stringify(clickRes));
    assert.equal(clickedCoords.length, 0, "A window-bound preview click must not use an unbound peer route");
    assert.equal(includeAxFalseCallsOnActionPeer, 0, "Broker must never wipe actionPeer AX indexes with include_ax: false");
    assert.equal(broker.state.paused, true, "Manual /api/interact must latch human takeover pause");

    // Resume AI after manual mini-window takeover so subsequent AI checks run normally
    const resumeAfterInteractRes = await fetch(`http://127.0.0.1:${webPort}/api/settings`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Sidecar-Token": token },
      body: JSON.stringify({ paused: false }),
    });
    assert.equal(resumeAfterInteractRes.status, 200);
    const resumedState = await resumeAfterInteractRes.json();
    assert.equal(resumedState.paused, false);

    // 3. AXRaise must also be intercepted (not just "Raise")
    const axRaiseRes = await client.request("tools/call", {
      name: "perform_secondary_action",
      arguments: { app: "com.example.AppA", element_index: "0", action: "AXRaise" },
      source: "ai",
    });
    assert.match(extractResultText(axRaiseRes), /Skipped Raise/);

    // 4. Switch to AppB (whose snapshot omitted PID) -> state.pid must NOT keep AppA's alive PID!
    // Then press cmd+q -> AppB exits and must NOT be relaunched by read-back or UI interact!
    await client.request("tools/call", {
      name: "get_app_state",
      arguments: { app: "com.example.AppB" },
      source: "ai",
    });
    await client.request("tools/call", {
      name: "press_key",
      arguments: { app: "com.example.AppB", key: "cmd+q" },
      source: "ai",
    });
    assert.equal(appBRelaunched, 0, "cmd+q read-back must not relaunch exited app");

    const deadClickRes = await (
      await fetch(`http://127.0.0.1:${webPort}/api/interact`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Sidecar-Token": token },
        body: JSON.stringify({ app: "com.example.AppB", kind: "click", normX: 0.5, normY: 0.5 }),
      })
    ).json();
    assert.equal(deadClickRes.ok, false);
    assert.equal(appBRelaunched, 0, "UI click on just-exited app must not relaunch it");
  } finally {
    await client.close();
    await broker.close();
  }
});

test("BrokerRpcClient reconnects after broker restart without double-executing mutating calls, and UI HTML is XSS-safe", async () => {
  const sock = `/tmp/agy-cua-restart-${process.pid}.sock`;
  let clickExecutions = 0;

  // Server 1: accepts connection, receives click request, and crashes mid-flight before replying!
  const crashingServer = net.createServer((conn) => {
    conn.on("data", () => {
      clickExecutions += 1;
      conn.destroy();
    });
  });
  await new Promise((r) => crashingServer.listen(sock, r));

  const client = new BrokerRpcClient({ socketPath: sock });
  await assert.rejects(
    () =>
      client.request("tools/call", {
        name: "click",
        arguments: { app: "com.apple.finder", x: 10, y: 10 },
      }),
    /closed|ECONNRESET/i
  );
  assert.equal(clickExecutions, 1, "Mid-flight disconnect must NEVER replay a mutating click a second time");
  await new Promise((r) => crashingServer.close(r));

  // Server 2: Sidecar restarts on the same socket path -> client must reconnect cleanly!
  const fakePeer = {
    async listTools() {
      return { tools: [{ name: "list_apps" }] };
    },
    async callTool() {
      return { isError: false, content: [{ type: "text", text: "Finder — com.apple.finder [running]" }] };
    },
    close() {},
  };
  const restartedBroker = new ComputerUseBrokerServer({
    webPort: 0,
    uiToken: "restart-token",
    socketPath: sock,
    actionPeer: fakePeer,
    streamPeer: fakePeer,
  });
  await restartedBroker.start();
  try {
    const listRes = await client.request("tools/list", {});
    assert.equal(listRes.tools[0].name, "list_apps");
  } finally {
    await client.close();
    await restartedBroker.close();
  }

  // Verify src/ui/index.html has zero innerHTML sinks and handles frameSeq reset across restarts
  const uiSource = readFileSync(UI_HTML_PATH, "utf8");
  assert.equal(/\.innerHTML\s*=/u.test(uiSource), false, "src/ui/index.html must not use .innerHTML assignments (XSS sink)");
  assert.match(uiSource, /brokerBootId/, "src/ui/index.html should track brokerBootId to reset displayedFrameSeq on sidecar restart");
});

test("Post-action read-back preserves drag diagnostic notes, /api/select-app surfaces windowless errors, and teardown isolates per-request dispatched flag", async () => {
  const sock = `/tmp/agy-cua-pass2-${process.pid}.sock`;
  const token = "pass2-token";
  const miniJpeg = Buffer.from([
    0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x03, 0x23, 0x05, 0x00, 0x01, 0x01, 0x11, 0x00,
    0xff, 0xd9,
  ]).toString("base64");

  const peer = {
    async listTools() {
      return { tools: [] };
    },
    async callTool(name, args = {}) {
      if (name === "list_apps") {
        return {
          isError: false,
          content: [
            {
              type: "text",
              text: [
                "AppA — com.example.AppA [running]",
                "WindowlessApp — com.example.Windowless [running]",
              ].join("\n"),
            },
          ],
        };
      }
      if (name === "get_app_state") {
        if (args.app === "com.example.Windowless") {
          return { isError: true, content: [{ type: "text", text: "No open windows found for WindowlessApp" }] };
        }
        return {
          isError: false,
          content: [
            { type: "text", text: `App=com.example.AppA (pid ${process.pid})\nWindow: "WinA", App: AppA.` },
            { type: "image", mimeType: "image/jpeg", data: miniJpeg },
          ],
        };
      }
      if (name === "drag") {
        return {
          isError: false,
          content: [{ type: "text", text: "ok\nDrag delivered via app_post: mouse events were posted directly." }],
        };
      }
      return { isError: false, content: [{ type: "text", text: "ok" }] };
    },
    close() {},
  };

  const broker = new ComputerUseBrokerServer({
    webPort: 0,
    uiToken: token,
    socketPath: sock,
    actionPeer: peer,
    streamPeer: peer,
    processIdentityFn: fixtureProcessIdentity,
    axBridge: createSingleWindowMockBridge({
      wid: 901,
      title: "WinA",
      width: 1280,
      height: 803,
      accessibility: false,
    }),
  });
  const { webPort } = await broker.start();
  const client = new BrokerRpcClient({ socketPath: sock });

  try {
    // 1. Observe WinA with single-window screenshot proof, then drag diagnostic note must be preserved alongside post-action read-back state
    await client.request("tools/call", {
      name: "get_app_state",
      arguments: { app: "com.example.AppA", include_ax: false, include_screenshot: true },
      source: "ai",
    });
    const dragRes = await client.request("tools/call", {
      name: "drag",
      arguments: { app: "com.example.AppA", from_x: 10, from_y: 10, to_x: 100, to_y: 100 },
      source: "ai",
    });
    assert.match(extractResultText(dragRes), /Drag delivered via app_post/);
    assert.match(extractResultText(dragRes), /Window: "WinA"/);

    // 2. Selecting a windowless app in UI must return ok: false with clear error message
    const selRes = await (
      await fetch(`http://127.0.0.1:${webPort}/api/select-app`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Sidecar-Token": token },
        body: JSON.stringify({ app: "com.example.Windowless" }),
      })
    ).json();
    assert.equal(selRes.ok, false);
    assert.match(String(selRes.error), /No open windows/);
  } finally {
    await client.close();
    await broker.close();
  }
});

test("Concurrent tool calls serialize cleanly, ai-repl gets safe read-back, and Focus-Steal Guard catches immediate & delayed Qt self-activation", async () => {
  const sock = `/tmp/agy-cua-guard-${process.pid}.sock`;
  const token = "guard-token";

  let inFlightActions = 0;
  let maxConcurrentActions = 0;
  const callOrder = [];

  let simulatedFront = { pid: 82290, processToken: "82290:fixture", bundleId: "com.google.antigravity" };
  const restoredPids = [];

  const focusController = {
    async getFrontmostApp() {
      return simulatedFront;
    },
    async restoreFrontmostApp(pid) {
      restoredPids.push(pid);
      simulatedFront = { pid, processToken: `${pid}:fixture`, bundleId: "com.google.antigravity" };
      return true;
    },
    sweepDelaysMs: [40, 110],
  };

  let triggerImmediateSteal = false;
  let triggerDelayedStealMs = 0;

  const miniJpeg = Buffer.from([
    0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x03, 0x23, 0x05, 0x00, 0x01, 0x01, 0x11, 0x00,
    0xff, 0xd9,
  ]).toString("base64");

  const peer = {
    async listTools() {
      return {
        tools: [
          { name: "get_app_state", description: "Read app state." },
          { name: "click", description: "Click target." },
        ],
      };
    },
    async callTool(name, args = {}) {
      inFlightActions += 1;
      maxConcurrentActions = Math.max(maxConcurrentActions, inFlightActions);
      callOrder.push(`${name}:${args.key || args.x || "state"}`);
      await new Promise((r) => setTimeout(r, 25));
      try {
        if (name === "list_apps") {
          return {
            isError: false,
            content: [{ type: "text", text: "剪映专业版 — com.lemon.lvpro [running]" }],
          };
        }
        if (name === "get_app_state") {
          return {
            isError: false,
            content: [
              {
                type: "text",
                text: `App=com.lemon.lvpro (pid ${process.pid})\nWindow: "剪映专业版", App: 剪映专业版.`,
              },
              { type: "image", mimeType: "image/jpeg", data: miniJpeg },
            ],
          };
        }
        if (name === "click") {
          if (triggerImmediateSteal) {
            simulatedFront = { pid: process.pid, processToken: `${process.pid}:fixture`, bundleId: "com.lemon.lvpro" };
          }
          if (triggerDelayedStealMs > 0) {
            setTimeout(() => {
              simulatedFront = { pid: process.pid, processToken: `${process.pid}:fixture`, bundleId: "com.lemon.lvpro" };
            }, triggerDelayedStealMs);
          }
          return { isError: false, content: [{ type: "text", text: "ok" }] };
        }
        return { isError: false, content: [{ type: "text", text: "ok" }] };
      } finally {
        inFlightActions -= 1;
      }
    },
    close() {},
  };

  const broker = new ComputerUseBrokerServer({
    webPort: 0,
    uiToken: token,
    socketPath: sock,
    actionPeer: peer,
    streamPeer: peer,
    processIdentityFn: fixtureProcessIdentity,
    focusController,
    axBridge: createSingleWindowMockBridge({ accessibility: false }),
    permissionsFn: async () => ({ platform: "darwin", accessibility: false, screenRecording: true }),
  });
  await broker.start();
  const client = new BrokerRpcClient({ socketPath: sock });

  try {
    // 0. tools/list injects the sidecar pill reminder into get_app_state description
    const toolsList = await client.request("tools/list", {});
    const getAppStateTool = toolsList.tools.find((t) => t.name === "get_app_state");
    assert.ok(
      getAppStateTool.description.includes(SIDECAR_PILL_MARKDOWN),
      "get_app_state description must include sidecar pill guidance for lazy-loaded MCP agents"
    );

    // 1. Fire 4 parallel tool calls (like step 191 in 9b849133) -> must serialize strictly with max concurrency 1
    const [r1, r2, r3, r4] = await Promise.all([
      client.request("tools/call", { name: "get_app_state", arguments: { app: "com.lemon.lvpro" }, source: "ai" }),
      client.request("tools/call", { name: "click", arguments: { app: "com.lemon.lvpro", x: 320, y: 725 }, source: "ai-repl" }),
      client.request("tools/call", { name: "press_key", arguments: { app: "com.lemon.lvpro", key: "super+a" }, source: "ai" }),
      client.request("tools/call", { name: "get_app_state", arguments: { app: "com.lemon.lvpro" }, source: "ai" }),
    ]);
    assert.equal(maxConcurrentActions, 1, "Concurrent executeToolCall invocations must never interleave on actionPeer");
    assert.equal(r1.isError, false);
    assert.match(extractResultText(r2), /Window: "剪映专业版"/, "ai-repl click must perform safe post-action read-back");
    assert.equal(r3.isError, false);
    assert.equal(r4.isError, false);

    // 2. Immediate Qt self-activation during click -> immediately restores Antigravity (pid 82290)
    triggerImmediateSteal = true;
    await client.request("tools/call", {
      name: "click",
      arguments: { app: "com.lemon.lvpro", x: 100, y: 100 },
      source: "ai",
    });
    triggerImmediateSteal = false;
    assert.equal(simulatedFront.pid, 82290);
    assert.ok(restoredPids.includes(82290), "Expected immediate focus theft to restore pid 82290");

    // 3. Delayed Qt window-transition self-activation (60ms after click returns) -> caught by post-action sweep!
    restoredPids.length = 0;
    triggerDelayedStealMs = 60;
    await client.request("tools/call", {
      name: "click",
      arguments: { app: "com.lemon.lvpro", x: 320, y: 725 },
      source: "ai",
    });
    triggerDelayedStealMs = 0;
    await new Promise((r) => setTimeout(r, 160));
    assert.equal(simulatedFront.pid, 82290);
    assert.ok(restoredPids.includes(82290), "Expected delayed window-transition focus theft to restore pid 82290");
  } finally {
    await client.close();
    await broker.close();
  }
});

test("NativeComputerUsePeer isolates socket namespaces and auto-recovers read-only calls from transient agent disconnects", async () => {
  const p1 = new NativeComputerUsePeer({ name: "action-engine" });
  const p2 = new NativeComputerUsePeer({ name: "stream-engine" });
  const ns1 = p1.envOverrides.OPEN_COMPUTER_USE_AGENT_SOCKET_NAMESPACE;
  const ns2 = p2.envOverrides.OPEN_COMPUTER_USE_AGENT_SOCKET_NAMESPACE;
  assert.ok(typeof ns1 === "string" && ns1.length > 0 && ns1.length <= 18);
  assert.ok(typeof ns2 === "string" && ns2.length > 0 && ns2.length <= 18);
  assert.notEqual(ns1, ns2, "actionPeer and streamPeer must never share the same app-agent socket namespace");
  p1.close();
  p2.close();

  // Simulate a mock MCP child script that crashes once on its first get_app_state with Code=3840, then succeeds on reboot
  const mockScript = `
    const fs = require("fs");
    const marker = process.env.MOCK_CRASH_MARKER;
    let buf = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf("\\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: {} } }) + "\\n");
        } else if (msg.method === "tools/call") {
          if (!fs.existsSync(marker)) {
            fs.writeFileSync(marker, "1");
            process.stderr.write('Error Domain=NSCocoaErrorDomain Code=3840 "Unterminated string around line 1, column 12."\\n');
            process.exit(1);
          }
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { isError: false, content: [{ type: "text", text: "recovered-ok" }] } }) + "\\n");
        }
      }
    });
  `;
  const markerPath = `/tmp/agy-cua-peer-recover-${process.pid}`;
  try {
    const fsMod = await import("node:fs");
    fsMod.rmSync(markerPath, { force: true });
    const recoveringPeer = new NativeComputerUsePeer({
      name: "recover-peer",
      command: process.execPath,
      args: ["-e", mockScript],
      envOverrides: { MOCK_CRASH_MARKER: markerPath },
    });
    try {
      const res = await recoveringPeer.callTool("get_app_state", { app: "com.lemon.lvpro" }, 5000);
      assert.equal(extractResultText(res), "recovered-ok");
    } finally {
      recoveringPeer.close();
      fsMod.rmSync(markerPath, { force: true });
    }
  } catch (err) {
    throw err;
  }
});

test("Mini-Window ignores tiny 84x84 floating AI-orb subwindows when a main editor window exists for the same PID", async () => {
  const sock = `/tmp/agy-cua-orb-${process.pid}.sock`;
  const token = "orb-token";

  // 84x84 JPEG (simulating 剪映's 42x42 pt floating AI assistant orb)
  const orb84Jpg = Buffer.from([
    0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x54, 0x00, 0x54, 0x01, 0x01, 0x11, 0x00, 0xff, 0xd9,
  ]).toString("base64");
  // 1280x705 JPEG (simulating 剪映's real main editor window)
  const main1280JpgBytes = Buffer.from([
    0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x02, 0xc1, 0x05, 0x00, 0x01, 0x01, 0x11, 0x00, 0xff, 0xd9,
  ]);

  const peer = {
    async listTools() {
      return { tools: [] };
    },
    async callTool(name) {
      if (name === "list_apps") {
        return { isError: false, content: [{ type: "text", text: "剪映专业版 — com.lemon.lvpro [running]" }] };
      }
      if (name === "get_app_state") {
        return {
          isError: false,
          content: [
            { type: "text", text: `App=com.lemon.lvpro (pid ${process.pid})\nWindow: "剪映专业版", App: 剪映专业版.` },
            { type: "image", mimeType: "image/jpeg", data: orb84Jpg },
          ],
        };
      }
      return { isError: false, content: [{ type: "text", text: "ok" }] };
    },
    close() {},
  };

  let fallbackCalls = 0;
  let promoteCalls = 0;
  const pointClicks = [];
  let peerClickCalled = false;

  const origCallTool = peer.callTool.bind(peer);
  peer.callTool = async (name, args) => {
    if (name === "click") {
      peerClickCalled = true;
      return {
        isError: true,
        content: [{ type: "text", text: "sky_click target is outside the snapshot window bounds" }],
      };
    }
    return origCallTool(name, args);
  };

  const broker = new ComputerUseBrokerServer({
    webPort: 0,
    uiToken: token,
    socketPath: sock,
    actionPeer: peer,
    streamPeer: peer,
    processIdentityFn: fixtureProcessIdentity,
    axBridge: createSingleWindowMockBridge({
      wid: 30442, title: "剪映专业版 - 主窗口", x: 100, y: 50, width: 1469, height: 810,
    }),
    promoteMainWindowFn: async (pid) => {
      assert.equal(pid, process.pid);
      promoteCalls += 1;
      return false; // Simulate stubborn custom Qt orb that stays AXFocusedWindow
    },
    mainWindowFallbackFn: async (pid) => {
      assert.equal(pid, process.pid);
      fallbackCalls += 1;
      return {
        data: main1280JpgBytes.toString("base64"),
        mimeType: "image/jpeg",
        wid: 30442,
        bounds: { x: 100, y: 50, width: 1469, height: 810 },
        imgWidth: 1280,
        imgHeight: 705,
        windowTitle: "剪映专业版 - 主窗口",
      };
    },
    pointClickFn: async (pid, screenX, screenY, opts) => {
      pointClicks.push({ pid, screenX, screenY, opts });
      return true;
    },
  });
  const { webPort } = await broker.start();
  const client = new BrokerRpcClient({ socketPath: sock });

  try {
    await client.request("tools/call", {
      name: "get_app_state",
      arguments: { app: "com.lemon.lvpro" },
      source: "ai",
    });
    const st = await (await fetch(`http://127.0.0.1:${webPort}/api/state?token=${token}`)).json();
    assert.ok(promoteCalls >= 1, "Expected Stage 1 background main-window focus promotion to be attempted");
    assert.ok(fallbackCalls >= 1, "Expected tiny 84x84 floating orb frame to trigger main-window fallback");
    assert.equal(st.frameWidth, 1280);
    assert.equal(st.frameHeight, 705);

    // Coordinate click after tiny-orb fallback must map onto real main window bounds instead of hitting 84x84 orb!
    const clickRes = await client.request("tools/call", {
      name: "click",
      arguments: { app: "com.lemon.lvpro", x: 640, y: 352.5 },
      source: "ai",
    });
    assert.equal(Boolean(clickRes?.isError), false, extractResultText(clickRes));
    assert.equal(peerClickCalled, false, "Must NOT send 1280x705 coordinates into peer holding 84x84 orb snapshot");
    assert.equal(pointClicks.length, 1);
    assert.equal(pointClicks[0].pid, process.pid);
    assert.ok(Math.abs(pointClicks[0].screenX - (100 + 1469 * 0.5)) < 1.5);
    assert.ok(Math.abs(pointClicks[0].screenY - (50 + 810 * 0.5)) < 1.5);
  } finally {
    await client.close();
    await broker.close();
  }
});

test("Focus-Steal Guard never yanks window back when user clicks 置顶 mid-action", async () => {
  const sock = `/tmp/agy-cua-epoch-${process.pid}.sock`;
  const token = "epoch-token";
  let currentFront = { pid: 1111, processToken: "1111:fixture", bundleId: "com.google.antigravity" };
  let restoredCount = 0;

  let releaseClick = null;
  const clickStarted = new Promise((resolve) => {
    releaseClick = resolve;
  });
  let finishClick = null;
  const clickGate = new Promise((resolve) => {
    finishClick = resolve;
  });

  const peer = {
    async listTools() {
      return { tools: [] };
    },
    async callTool(name) {
      if (name === "list_apps") {
        return { isError: false, content: [{ type: "text", text: "剪映专业版 — com.lemon.lvpro [running]" }] };
      }
      if (name === "get_app_state") {
        return {
          isError: false,
          content: [{ type: "text", text: `App=com.lemon.lvpro (pid ${process.pid})\nWindow: "剪映专业版", App: 剪映专业版.` }],
        };
      }
      if (name === "click") {
        releaseClick();
        await clickGate;
        return { isError: false, content: [{ type: "text", text: "ok" }] };
      }
      return { isError: false, content: [{ type: "text", text: "ok" }] };
    },
    close() {},
  };

  const broker = new ComputerUseBrokerServer({
    webPort: 0,
    uiToken: token,
    socketPath: sock,
    actionPeer: peer,
    streamPeer: peer,
    processIdentityFn: fixtureProcessIdentity,
    focusController: {
      async getFrontmostApp() {
        return currentFront;
      },
      async restoreFrontmostApp() {
        restoredCount += 1;
        return true;
      },
      sweepDelaysMs: [40, 90],
    },
  });
  const { webPort } = await broker.start();
  const client = new BrokerRpcClient({ socketPath: sock });

  try {
    await client.request("tools/call", {
      name: "get_app_state",
      arguments: { app: "com.lemon.lvpro" },
      source: "ai",
    });

    const inflightClick = client.request("tools/call", {
      name: "click",
      arguments: { app: "com.lemon.lvpro", element_index: "1" },
      source: "ai",
    });
    await Promise.race([clickStarted, inflightClick.then((early) => assert.fail(extractResultText(early)))]);

    // User intentionally clicks "置顶" while AI click is in-flight!
    currentFront = { pid: process.pid, processToken: `${process.pid}:fixture`, bundleId: "com.lemon.lvpro" };
    await fetch(`http://127.0.0.1:${webPort}/api/bring-to-front`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Sidecar-Token": token },
      body: JSON.stringify({ app: "com.lemon.lvpro" }),
    });

    finishClick();
    await inflightClick;
    await new Promise((r) => setTimeout(r, 150));

    assert.equal(restoredCount, 0, "Focus-Steal Guard must NOT fight user's intentional 置顶 click");
  } finally {
    await client.close();
    await broker.close();
  }
});

test("Broker forces window_placement='keep' (.readOnly), downgrades AI click_method='accessibility', and guards cold-cache localized app names", async () => {
  const sock = `/tmp/agy-cua-keep-${process.pid}.sock`;
  const token = "keep-token";
  const observedPlacements = [];
  const observedClickMethods = [];
  let currentFront = { pid: 2222, processToken: "2222:fixture", bundleId: "com.google.antigravity", displayName: "Antigravity" };
  const restoredPids = [];

  const peer = {
    async listTools() {
      return { tools: [] };
    },
    async callTool(name, args) {
      if (name === "list_apps") {
        return {
          isError: false,
          content: [{ type: "text", text: "剪映专业版 — com.lemon.lvpro [running]" }],
        };
      }
      if (name === "get_app_state") {
        observedPlacements.push(args.window_placement);
        return {
          isError: false,
          content: [
            {
              type: "text",
              text: `App=com.lemon.lvpro (pid ${process.pid})\nWindow: "剪映专业版", App: 剪映专业版.\n\t81 按钮 朗读`,
            },
          ],
        };
      }
      if (name === "click") {
        observedClickMethods.push(args.click_method);
        if (args.click_method === "sky_click") {
          return { isError: false, content: [{ type: "text", text: "ok" }] };
        }
        return { isError: true, content: [{ type: "text", text: "failed" }] };
      }
      if (name === "set_value") {
        // Simulate Qt self-activation inside AXSetValue!
        currentFront = { pid: process.pid, processToken: `${process.pid}:fixture`, bundleId: "com.lemon.lvpro", displayName: "剪映专业版" };
        return { isError: false, content: [{ type: "text", text: "ok" }] };
      }
      return { isError: false, content: [{ type: "text", text: "ok" }] };
    },
    close() {},
  };

  const broker = new ComputerUseBrokerServer({
    webPort: 0,
    uiToken: token,
    socketPath: sock,
    actionPeer: peer,
    streamPeer: peer,
    processIdentityFn: fixtureProcessIdentity,
    focusController: {
      async getFrontmostApp() {
        return currentFront;
      },
      async restoreFrontmostApp(pid) {
        restoredPids.push(pid);
        currentFront = { pid, processToken: `${pid}:fixture`, bundleId: "com.google.antigravity", displayName: "Antigravity" };
        return true;
      },
      sweepDelaysMs: [],
    },
  });
  await broker.start();
  const client = new BrokerRpcClient({ socketPath: sock });

  try {
    // 1. Cold-cache AI click with Chinese display name + explicit click_method: "accessibility"
    // Must pre-warm with window_placement: "keep" and execute via "sky_click" (never AXPress first)!
    const clickRes = await client.request("tools/call", {
      name: "click",
      arguments: { app: "剪映专业版", element_index: "81", click_method: "accessibility" },
      source: "ai",
    });
    assert.equal(Boolean(clickRes?.isError), false);
    assert.equal(observedClickMethods[0], "sky_click");
    assert.ok(observedPlacements.length >= 1);
    for (const wp of observedPlacements) {
      assert.equal(wp, "keep", `Expected window_placement='keep' (.readOnly), got '${wp}'`);
    }

    // 2. Even if caller passes window_placement: "restore", broker must force "keep"
    await client.request("tools/call", {
      name: "get_app_state",
      arguments: { app: "剪映专业版", window_placement: "restore" },
      source: "ai",
    });
    assert.equal(observedPlacements.at(-1), "keep");

    // 3. If Qt self-activates during set_value on Chinese app name, Focus-Steal Guard reclaims Antigravity!
    await client.request("tools/call", {
      name: "set_value",
      arguments: { app: "剪映专业版", element_index: "81", value: "hello" },
      source: "ai",
    });
    assert.ok(restoredPids.includes(2222), "Expected Focus-Steal Guard to restore Antigravity PID 2222");
  } finally {
    await client.close();
    await broker.close();
  }
});

test("Closed-loop @sN:index STALE_REF, PID generation mismatch, pure JSON query snapshot_id, and advertised secondary actions", async () => {
  const sock = `/tmp/agy-cua-closedloop-${process.pid}.sock`;
  const token = "closed-loop-token";
  let screenPhase = 1;
  let processGeneration = "gen-1";
  const dispatchedCalls = [];

  const jpgA = Buffer.from([
    0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x01, 0xe0, 0x02, 0x80, 0x01, 0x01, 0x11, 0x00, 0xff, 0xd9,
  ]).toString("base64");

  const peer = {
    async listTools() {
      return {
        tools: [
          { name: "list_apps", description: "list" },
          { name: "get_app_state", description: "state" },
          { name: "query", description: "query" },
          { name: "click", description: "click" },
          { name: "perform_secondary_action", description: "sec" },
        ],
      };
    },
    async callTool(name, args) {
      if (name === "list_apps") {
        return {
          isError: false,
          content: [{ type: "text", text: "Notes — com.apple.Notes [running]" }],
        };
      }
      if (name === "get_app_state") {
        const snapshotText =
          screenPhase === 1
            ? [
                `App=com.apple.Notes (pid ${process.pid})`,
                'Window: "Compose", App: Notes.',
                "\t1 按钮 发送 Secondary Actions: AXPress, ShowMenu ID: btn_send",
                "\t2 AXTextField 内容 ID: body_field",
              ].join("\n")
            : [
                `App=com.apple.Notes (pid ${process.pid})`,
                'Window: "Sent Confirmation", App: Notes.',
                "\t1 按钮 确定 Secondary Actions: Confirm ID: btn_done",
                "\t2 按钮 关闭 Secondary Actions: Cancel ID: btn_cancel",
              ].join("\n");
        return {
          isError: false,
          content: [
            { type: "text", text: snapshotText },
            ...(args.include_screenshot !== false
              ? [{ type: "image", data: jpgA, mimeType: "image/jpeg" }]
              : []),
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
                matches: [{ index: 1, role: "按钮", title: "发送", identifier: "btn_send" }],
                truncated: false,
                stop_reason: "complete",
              }),
            },
          ],
        };
      }
      dispatchedCalls.push({ name, args });
      if (name === "click") {
        screenPhase = 2; // Simulate UI transition after click
      }
      return { isError: false, content: [{ type: "text", text: "ok" }] };
    },
    close() {},
  };

  const broker = new ComputerUseBrokerServer({
    webPort: 0,
    uiToken: token,
    socketPath: sock,
    actionPeer: peer,
    streamPeer: peer,
    processIdentityFn: async (pid) => ({
      pid,
      startTimeText: processGeneration,
      processToken: `${pid}:${processGeneration}`,
    }),
    permissionsFn: async () => ({
      platform: "darwin",
      accessibility: true,
      screenRecording: true,
      checkedAt: Date.now(),
    }),
  });
  await broker.start();
  const client = new BrokerRpcClient({ socketPath: sock });

  try {
    // 1. Initial get_app_state issues s1
    const s1Res = await client.request("tools/call", {
      name: "get_app_state",
      arguments: { app: "com.apple.Notes" },
      source: "ai",
    });
    assert.match(s1Res.content[0].text, /\[Snapshot: s1 \| PID:/);

    // 2. query returns strictly valid JSON with injected snapshot_id ("s2") for computer-use-js
    const queryRes = await client.request("tools/call", {
      name: "query",
      arguments: { app: "com.apple.Notes", role: "按钮" },
      source: "ai-repl",
    });
    const parsedQuery = JSON.parse(queryRes.content[0].text);
    assert.equal(parsedQuery.snapshot_id, "s2");
    assert.equal(parsedQuery.window_title, "Compose");

    // 3. Click @s1:1 unwraps "1" for native actionPeer and triggers UI transition -> s3
    const clickRes = await client.request("tools/call", {
      name: "click",
      arguments: { app: "com.apple.Notes", element_index: "@s1:1" },
      source: "ai",
    });
    assert.equal(Boolean(clickRes?.isError), false);
    assert.equal(dispatchedCalls[0].args.element_index, "1");
    assert.equal(dispatchedCalls[0].args.snapshot_id, undefined);
    assert.match(clickRes.content.map((c) => c.text).join("\n"), /\[Snapshot: s3 \|/);

    // 4. Retrying stale @s1:1 is rejected fail-closed with STALE_REF BEFORE hitting actionPeer!
    const countBeforeStale = dispatchedCalls.length;
    const staleRes = await client.request("tools/call", {
      name: "click",
      arguments: { app: "com.apple.Notes", element_index: "@s1:1" },
      source: "ai",
    });
    assert.equal(staleRes.isError, true);
    assert.match(staleRes.content[0].text, /ErrorCode:\s*STALE_REF/);
    assert.match(staleRes.content[0].text, /当前最新快照为\s*s3/);
    assert.equal(dispatchedCalls.length, countBeforeStale);

    // 5. Unadvertised perform_secondary_action returns ACTION_NOT_SUPPORTED; advertised case-normalizes
    const badSec = await client.request("tools/call", {
      name: "perform_secondary_action",
      arguments: { app: "com.apple.Notes", element_index: "@s3:1", action: "AXDelete" },
      source: "ai",
    });
    assert.equal(badSec.isError, true);
    assert.match(badSec.content[0].text, /\[ACTION_NOT_SUPPORTED\]/);

    const okSec = await client.request("tools/call", {
      name: "perform_secondary_action",
      arguments: { app: "com.apple.Notes", element_index: "@s3:1", action: "confirm" },
      source: "ai",
    });
    assert.equal(Boolean(okSec?.isError), false);
    assert.equal(dispatchedCalls.at(-1).name, "perform_secondary_action");
    assert.equal(dispatchedCalls.at(-1).args.action, "Confirm");

    // 6. Recycled PID generation mismatch rejects @s3:1 with STALE_REF
    processGeneration = "gen-2-restarted";
    const recycledRes = await client.request("tools/call", {
      name: "click",
      arguments: { app: "com.apple.Notes", element_index: "@s3:1" },
      source: "ai",
    });
    assert.equal(recycledRes.isError, true);
    assert.match(recycledRes.content[0].text, /ErrorCode:\s*STALE_REF/);

    const stateJson = await (
      await fetch(`http://127.0.0.1:${broker.webPort}/api/state?token=${token}`)
    ).json();
    assert.equal(stateJson.headlessStats.staleRefsBlocked >= 2, true);
    assert.equal(stateJson.recentActions.some((a) => a.type === "stale_ref"), true);
  } finally {
    await client.close();
    await broker.close();
  }
});

test("Headless AX fallbacks (AXSelectedText/AXScrollBar/AXShowMenu), set_value readback & secure masking, adaptive SelfActivationTracker, and permissions diagnostics", async () => {
  const sock = `/tmp/agy-cua-headless-${process.pid}.sock`;
  const token = "headless-token";
  let currentFront = { pid: 2222, processToken: "2222:fixture", bundleId: "com.google.antigravity", displayName: "Antigravity" };
  let fieldValue = "";
  let selectedTextMode = "succeed";
  const triedClickMethods = [];
  const typedTextCalls = [];

  const peer = {
    async listTools() {
      return {
        tools: [
          { name: "list_apps" },
          { name: "get_app_state" },
          { name: "click" },
          { name: "type_text" },
          { name: "scroll" },
          { name: "set_value" },
        ],
      };
    },
    async callTool(name, args) {
      if (name === "list_apps") {
        return {
          isError: false,
          content: [{ type: "text", text: "TextEdit — com.apple.TextEdit [running]" }],
        };
      }
      if (name === "get_app_state") {
        return {
          isError: false,
          content: [
            {
              type: "text",
              text: [
                `App=com.apple.TextEdit (pid ${process.pid})`,
                'Window: "Document", App: TextEdit.',
                `\t1 AXTextField Value: "${fieldValue}" ID: search_box`,
                '\t2 AXSecureTextField ID: secret_box',
              ].join("\n"),
            },
          ],
        };
      }
      if (name === "click") {
        triedClickMethods.push(args.click_method);
        if (args.click_method === "accessibility") {
          // Simulate self-activation ONLY when accessibility is called
          currentFront = { pid: process.pid, processToken: `${process.pid}:fixture`, bundleId: "com.apple.TextEdit", displayName: "TextEdit" };
          return { isError: false, content: [{ type: "text", text: "ok" }] };
        }
        return { isError: true, content: [{ type: "text", text: "coordinate miss" }] };
      }
      if (name === "type_text") {
        typedTextCalls.push(args);
        return { isError: false, content: [{ type: "text", text: "ok" }] };
      }
      if (name === "scroll") {
        return { isError: true, content: [{ type: "text", text: "no scroll wheel target" }] };
      }
      if (name === "set_value") {
        if (String(args.element_index) === "1") {
          fieldValue = args.value;
        }
        return { isError: false, content: [{ type: "text", text: "ok" }] };
      }
      return { isError: false, content: [{ type: "text", text: "ok" }] };
    },
    close() {},
  };

  const broker = new ComputerUseBrokerServer({
    webPort: 0,
    uiToken: token,
    socketPath: sock,
    actionPeer: peer,
    streamPeer: peer,
    processIdentityFn: fixtureProcessIdentity,
    focusController: {
      async getFrontmostApp() {
        return currentFront;
      },
      async restoreFrontmostApp(pid) {
        currentFront = { pid, processToken: `${pid}:fixture`, bundleId: "com.google.antigravity", displayName: "Antigravity" };
        return true;
      },
      sweepDelaysMs: [],
    },
    permissionsFn: async () => ({
      platform: "darwin",
      accessibility: false,
      screenRecording: true,
      checkedAt: Date.now(),
    }),
    selectedTextInsertFn: async (_pid, text) => {
      if (selectedTextMode === "succeed") {
        fieldValue = text;
        return { delivered: true, verified: true, reason: "ok" };
      }
      return { delivered: false, verified: false, reason: "not_settable" };
    },
    axScrollFallbackFn: async () => ({ delivered: true, verified: true, reason: "ok" }),
    contextMenuFallbackFn: async () => ({ delivered: true, verified: false, reason: "ok" }),
  });
  await broker.start();
  const client = new BrokerRpcClient({ socketPath: sock });

  try {
    // 1. Permissions endpoint & /api/state report missing Accessibility cleanly without OS prompt
    const state1 = await (
      await fetch(`http://127.0.0.1:${broker.webPort}/api/state?token=${token}`)
    ).json();
    assert.deepEqual(state1.permissions, {
      platform: "darwin",
      accessibility: false,
      screenRecording: true,
    });

    // 2. CJK type_text takes AXSelectedText fast-path first, then seamlessly falls back to sky_key
    await client.request("tools/call", {
      name: "get_app_state",
      arguments: { app: "com.apple.TextEdit" },
      source: "ai",
    });
    const axType = await client.request("tools/call", {
      name: "type_text",
      arguments: { app: "com.apple.TextEdit", text: "你好世界" },
      source: "ai",
    });
    assert.equal(Boolean(axType.isError), false);
    assert.match(axType.content[0].text, /Route: type_text:ax_selected_text/);
    assert.equal(typedTextCalls.length, 0);

    selectedTextMode = "fallback";
    const keyFallback = await client.request("tools/call", {
      name: "type_text",
      arguments: { app: "com.apple.TextEdit", text: "第二段" },
      source: "ai",
    });
    assert.equal(Boolean(keyFallback.isError), false);
    assert.equal(typedTextCalls.length, 1);
    assert.equal(typedTextCalls[0].key_method, "sky_key");

    // 3. scroll fallback to AXScrollBar marks delivered_verified
    const scrollRes = await client.request("tools/call", {
      name: "scroll",
      arguments: { app: "com.apple.TextEdit", element_index: "1", direction: "down", pages: 1 },
      source: "ai",
    });
    assert.equal(Boolean(scrollRes.isError), false);
    assert.match(scrollRes.content[0].text, /Route: scroll:ax_scrollbar/);
    assert.match(scrollRes.content[0].text, /delivered_verified/);

    // 4. right-click falls back to AXShowMenu when native right-click errors
    const rClickRes = await client.request("tools/call", {
      name: "click",
      arguments: { app: "com.apple.TextEdit", element_index: "1", mouse_button: "right" },
      source: "ai",
    });
    assert.equal(Boolean(rClickRes.isError), false);
    assert.match(rClickRes.content[0].text, /Route: click:ax_show_menu/);

    // 5. set_value normal readback verified & AXSecureTextField redacted in logs + response!
    const setNorm = await client.request("tools/call", {
      name: "set_value",
      arguments: { app: "com.apple.TextEdit", element_index: "1", value: "query123" },
      source: "ai",
    });
    assert.match(setNorm.content[0].text, /Delivery: delivered_verified/);

    const setSec = await client.request("tools/call", {
      name: "set_value",
      arguments: { app: "com.apple.TextEdit", element_index: "2", value: "MyUltraSecret99" },
      source: "ai",
    });
    const secAllText = setSec.content.map((c) => c.text || "").join("\n");
    assert.match(secAllText, /value redacted/);
    assert.equal(secAllText.includes("MyUltraSecret99"), false);
    assert.equal(secAllText.includes("TopSecretPwd"), false);

    // 6. Adaptive SelfActivationTracker learns from accessibility steal and blocks it next time!
    await client.request("tools/call", {
      name: "click",
      arguments: { app: "com.apple.TextEdit", element_index: "1", click_method: "accessibility" },
      source: "ai",
    });
    assert.deepEqual(triedClickMethods.slice(-3), ["sky_click", "app_post", "accessibility"]);

    triedClickMethods.length = 0;
    await client.request("tools/call", {
      name: "click",
      arguments: { app: "com.apple.TextEdit", element_index: "1", click_method: "accessibility" },
      source: "ai",
    });
    assert.deepEqual(triedClickMethods, ["sky_click", "app_post"]);

    const finalState = await (
      await fetch(`http://127.0.0.1:${broker.webPort}/api/state?token=${token}`)
    ).json();
    assert.equal(finalState.headlessStats.focusStealsPrevented >= 1, true);
    assert.equal(finalState.recentActions.some((a) => a.type === "focus_guard"), true);
    assert.equal(
      JSON.stringify(finalState.recentActions).includes("MyUltraSecret99"),
      false,
      "Secure text value must never appear in Mini-Window logs"
    );
  } finally {
    await client.close();
    await broker.close();
  }
});

test("Live AXUIElementRef pre-dispatch guard catches async background destruction, modal sheets, and layout shifts", async () => {
  const sock = `/tmp/agy-cua-liveax-${process.pid}.sock`;
  const boundSnapshots = [];
  let liveMode = "ok";
  let currentAxLine1 = "\t1 按钮 确定 ID: btn_ok";
  let clickCalls = 0;

  const peer = {
    async listTools() {
      return [];
    },
    async callTool(name) {
      if (name === "list_apps") {
        return {
          isError: false,
          content: [{ type: "text", text: "Demo — com.example.Demo [running]" }],
        };
      }
      if (name === "get_app_state") {
        return {
          isError: false,
          content: [
            {
              type: "text",
              text: [
                `App=com.example.Demo (pid ${process.pid})`,
                'Window: "Workspace", App: Demo.',
                currentAxLine1,
              ].join("\n"),
            },
          ],
        };
      }
      if (name === "click") {
        clickCalls += 1;
        return { isError: false, content: [{ type: "text", text: "ok" }] };
      }
      return { isError: false, content: [{ type: "text", text: "ok" }] };
    },
    close() {},
  };

  const mockAxBridge = {
    async bindSnapshot(payload) {
      boundSnapshots.push(payload.snapshotId);
      return { bound: true, snapshotId: payload.snapshotId };
    },
    async verifyLiveRef({ snapshotId, elementIndex }) {
      if (liveMode === "destroyed") {
        return {
          ok: false,
          reason: "element_destroyed_in_background",
          message: `Element @${snapshotId}:${elementIndex} was destroyed asynchronously in the background.`,
        };
      }
      if (liveMode === "modal") {
        return {
          ok: false,
          reason: "modal_sheet_appeared",
          message: `A modal dialog/sheet appeared asynchronously over the window after snapshot ${snapshotId}.`,
        };
      }
      if (liveMode === "moved_once") {
        liveMode = "ok";
        return {
          ok: false,
          moved: true,
          reason: "element_moved_in_background",
          message: `Element @${snapshotId}:${elementIndex} shifted position inside the window asynchronously.`,
        };
      }
      if (liveMode === "moved_shifted_index") {
        liveMode = "ok";
        currentAxLine1 = "\t1 按钮 顶部新横幅 ID: btn_banner";
        return {
          ok: false,
          moved: true,
          reason: "element_moved_in_background",
          message: `Element @${snapshotId}:${elementIndex} shifted position inside the window asynchronously.`,
        };
      }
      return { ok: true };
    },
    async dropSnapshots() {
      return { ok: true };
    },
    async close() {},
  };

  const broker = new ComputerUseBrokerServer({
    webPort: 0,
    uiToken: "liveax-tok",
    socketPath: sock,
    actionPeer: peer,
    streamPeer: peer,
    processIdentityFn: fixtureProcessIdentity,
    axBridge: mockAxBridge,
    focusController: {
      async getFrontmostApp() {
        return { pid: 2222, bundleId: "com.google.antigravity", displayName: "Antigravity" };
      },
      async restoreFrontmostApp() {
        return true;
      },
      sweepDelaysMs: [],
    },
  });
  await broker.start();
  const client = new BrokerRpcClient({ socketPath: sock });

  try {
    // 1. Async background element destruction between snapshots blocks @s1:1 BEFORE native click
    await client.request("tools/call", {
      name: "get_app_state",
      arguments: { app: "com.example.Demo" },
      source: "ai",
    });
    assert.deepEqual(boundSnapshots, ["s1"]);

    liveMode = "destroyed";
    const destroyedRes = await client.request("tools/call", {
      name: "click",
      arguments: { app: "com.example.Demo", element_index: "@s1:1" },
      source: "ai",
    });
    assert.equal(destroyedRes.isError, true);
    assert.match(destroyedRes.content[0].text, /ErrorCode: STALE_REF/);
    assert.match(destroyedRes.content[0].text, /destroyed asynchronously/);
    assert.equal(clickCalls, 0);

    // 2. Async modal sheet appearing over background window blocks even unpinned index "1"
    await client.request("tools/call", {
      name: "get_app_state",
      arguments: { app: "com.example.Demo" },
      source: "ai",
    });
    liveMode = "modal";
    const modalRes = await client.request("tools/call", {
      name: "click",
      arguments: { app: "com.example.Demo", element_index: "1" },
      source: "ai",
    });
    assert.equal(modalRes.isError, true);
    assert.match(modalRes.content[0].text, /ErrorCode: STALE_REF/);
    assert.match(modalRes.content[0].text, /modal dialog\/sheet/);
    assert.equal(clickCalls, 0);

    // 3. Layout shift on pinned @s3:1 strictly returns STALE_REF
    await client.request("tools/call", {
      name: "get_app_state",
      arguments: { app: "com.example.Demo" },
      source: "ai",
    });
    liveMode = "moved_once";
    const pinnedMoved = await client.request("tools/call", {
      name: "click",
      arguments: { app: "com.example.Demo", element_index: "@s3:1" },
      source: "ai",
    });
    assert.equal(pinnedMoved.isError, true);
    assert.match(pinnedMoved.content[0].text, /ErrorCode: STALE_REF/);
    assert.equal(clickCalls, 0);

    // 4. Layout shift on unpinned "1" with unchanged fingerprint auto-refreshes coordinates and clicks!
    await client.request("tools/call", {
      name: "get_app_state",
      arguments: { app: "com.example.Demo" },
      source: "ai",
    });
    liveMode = "moved_once";
    const unpinnedMovedOk = await client.request("tools/call", {
      name: "click",
      arguments: { app: "com.example.Demo", element_index: "1" },
      source: "ai",
    });
    assert.equal(Boolean(unpinnedMovedOk.isError), false);
    assert.equal(clickCalls, 1);

    // 5. Layout shift on unpinned "1" where a new banner replaced index #1 fails closed with STALE_REF!
    liveMode = "moved_shifted_index";
    const unpinnedShiftedBanner = await client.request("tools/call", {
      name: "click",
      arguments: { app: "com.example.Demo", element_index: "1" },
      source: "ai",
    });
    assert.equal(unpinnedShiftedBanner.isError, true);
    assert.match(unpinnedShiftedBanner.content[0].text, /ErrorCode: STALE_REF/);
    assert.equal(clickCalls, 1, "Must NOT click the newly inserted banner at index #1");
  } finally {
    await client.close();
    await broker.close();
  }
});

test("Electron AXManualAccessibility lazy wake-up populates DOM AX tree on cold start and memoizes per process generation", async () => {
  const sock = `/tmp/agy-cua-electron-${process.pid}.sock`;
  let manualAxEnabled = false;
  let wakeCalls = 0;
  let procGen = "6100:1001";

  const peer = {
    async listTools() {
      return [];
    },
    async callTool(name) {
      if (name === "list_apps") {
        return {
          isError: false,
          content: [{ type: "text", text: "Slack — com.tinyspeck.slackmacgap [running]" }],
        };
      }
      if (name === "get_app_state") {
        const lines = [
          "App=com.tinyspeck.slackmacgap (pid 6100)",
          'Window: "Slack - General", App: Slack.',
          "\t1 AXWindow Slack",
        ];
        if (manualAxEnabled) {
          lines.push("\t10 按钮 发送消息 ID: send_btn");
          lines.push('\t11 文本框 Value: "" ID: msg_input');
        }
        return { isError: false, content: [{ type: "text", text: lines.join("\n") }] };
      }
      if (name === "query") {
        return {
          isError: false,
          content: [
            {
              type: "text",
              text: JSON.stringify({
                matches: manualAxEnabled
                  ? [{ index: 10, role: "按钮", title: "发送消息", identifier: "send_btn" }]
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
    uiToken: "elec-tok",
    socketPath: sock,
    actionPeer: peer,
    streamPeer: peer,
    processIdentityFn: async (pid) => ({ pid, processToken: procGen }),
    rendererAccessibilityFn: async () => {
      wakeCalls += 1;
      if (!manualAxEnabled) {
        manualAxEnabled = true;
        return { supported: true, changed: true, enabled: true };
      }
      return { supported: true, changed: false, enabled: true };
    },
    focusController: {
      async getFrontmostApp() {
        return { pid: 2222, bundleId: "com.google.antigravity", displayName: "Antigravity" };
      },
      async restoreFrontmostApp() {
        return true;
      },
      sweepDelaysMs: [],
    },
  });
  await broker.start();
  const client = new BrokerRpcClient({ socketPath: sock });

  try {
    // 1. Cold-start get_app_state wakes AXManualAccessibility and returns full DOM AX controls in s1!
    const snap1 = await client.request("tools/call", {
      name: "get_app_state",
      arguments: { app: "com.tinyspeck.slackmacgap" },
      source: "ai",
    });
    const text1 = extractResultText(snap1);
    assert.match(text1, /\[Snapshot: s1\b/);
    assert.match(text1, /10 按钮 发送消息/);
    assert.equal(wakeCalls, 1);

    // 2. Subsequent get_app_state & query on the same process generation are memoized (no redundant wake)
    await client.request("tools/call", {
      name: "get_app_state",
      arguments: { app: "com.tinyspeck.slackmacgap" },
      source: "ai",
    });
    await client.request("tools/call", {
      name: "query",
      arguments: { app: "com.tinyspeck.slackmacgap", text: "发送" },
      source: "ai",
    });
    assert.equal(wakeCalls, 1);

    // 3. When Electron app restarts with a new processToken, AXManualAccessibility wakes again!
    manualAxEnabled = false;
    procGen = "6100:2002";
    const snapAfterRestart = await client.request("tools/call", {
      name: "get_app_state",
      arguments: { app: "com.tinyspeck.slackmacgap" },
      source: "ai",
    });
    assert.match(extractResultText(snapAfterRestart), /10 按钮 发送消息/);
    assert.equal(wakeCalls, 2);
  } finally {
    await client.close();
    await broker.close();
  }
});

test("Identifier-free AXShowMenu / AXScrollBar & adaptive set_value sky_bypass stop Qt set_value focus theft", async () => {
  const sock = `/tmp/agy-cua-qtsetval-${process.pid}.sock`;
  let currentFront = { pid: 2222, processToken: "2222:fixture", bundleId: "com.google.antigravity", displayName: "Antigravity" };
  let subtitleValue = "旧字幕";
  let nativeSetValueCalls = 0;
  let focusRestoreCalls = 0;
  const peerLog = [];
  const bridgeHandleCalls = [];

  const peer = {
    async listTools() {
      return [];
    },
    async callTool(name, args = {}) {
      peerLog.push({ name, args });
      if (name === "list_apps") {
        return {
          isError: false,
          content: [{ type: "text", text: "剪映专业版 — com.lemon.lvpro [running]" }],
        };
      }
      if (name === "get_app_state") {
        return {
          isError: false,
          content: [
            {
              type: "text",
              text: [
                `App=com.lemon.lvpro (pid ${process.pid})`,
                'Window: "草稿工程", App: 剪映专业版.',
                `\t1 AXTextField Value: "${subtitleValue}"`,
                "\t2 AXSecureTextField",
                "\t3 按钮 轨道片段 Secondary Actions: AXPress, AXShowMenu",
              ].join("\n"),
            },
          ],
        };
      }
      if (name === "click") {
        if ((args.mouse_button || "left") === "right") {
          return { isError: true, content: [{ type: "text", text: "right click unsupported" }] };
        }
        return { isError: false, content: [{ type: "text", text: "ok" }] };
      }
      if (name === "scroll") {
        return { isError: true, content: [{ type: "text", text: "wheel unsupported" }] };
      }
      if (name === "press_key") {
        if (args.key === "BackSpace") {
          subtitleValue = "";
        }
        return { isError: false, content: [{ type: "text", text: "ok" }] };
      }
      if (name === "type_text") {
        subtitleValue += String(args.text || "");
        return { isError: false, content: [{ type: "text", text: "ok" }] };
      }
      if (name === "set_value") {
        nativeSetValueCalls += 1;
        // Simulate Qt/剪映 calling activateIgnoringOtherApps inside AXValue setter!
        currentFront = { pid: process.pid, processToken: `${process.pid}:fixture`, bundleId: "com.lemon.lvpro", displayName: "剪映专业版" };
        if (String(args.element_index) === "1") {
          subtitleValue = String(args.value || "");
        }
        return { isError: false, content: [{ type: "text", text: "ok" }] };
      }
      return { isError: false, content: [{ type: "text", text: "ok" }] };
    },
    close() {},
  };

  const mockAxBridge = {
    async bindSnapshot() {
      return { bound: true };
    },
    async verifyLiveRef() {
      return { ok: true };
    },
    async triggerContextMenu(pid, payload) {
      bridgeHandleCalls.push({ op: "context_menu", pid, ...payload });
      return { delivered: true, verified: true, reason: "ok" };
    },
    async scroll(pid, payload) {
      bridgeHandleCalls.push({ op: "scroll", pid, ...payload });
      return { delivered: true, verified: true, reason: "ok" };
    },
    async dropSnapshots() {
      return { ok: true };
    },
    async close() {},
  };

  const broker = new ComputerUseBrokerServer({
    webPort: 0,
    uiToken: "qt-tok",
    socketPath: sock,
    actionPeer: peer,
    streamPeer: peer,
    processIdentityFn: fixtureProcessIdentity,
    axBridge: mockAxBridge,
    focusController: {
      async getFrontmostApp() {
        return currentFront;
      },
      async restoreFrontmostApp(pid) {
        focusRestoreCalls += 1;
        currentFront = { pid, processToken: `${pid}:fixture`, bundleId: "com.google.antigravity", displayName: "Antigravity" };
        return true;
      },
      sweepDelaysMs: [],
    },
  });
  await broker.start();
  const client = new BrokerRpcClient({ socketPath: sock });

  try {
    await client.request("tools/call", {
      name: "get_app_state",
      arguments: { app: "com.lemon.lvpro" },
      source: "ai",
    });

    // 1. Element #3 has NO AXIdentifier -> right-click & scroll still succeed via retained snapshot handle!
    const ctxClick = await client.request("tools/call", {
      name: "click",
      arguments: { app: "com.lemon.lvpro", element_index: "3", mouse_button: "right" },
      source: "ai",
    });
    assert.equal(Boolean(ctxClick.isError), false);
    assert.match(ctxClick.content[0].text, /Route: click:ax_show_menu/);
    assert.equal(bridgeHandleCalls[0].elementIndex, "3");
    assert.equal(bridgeHandleCalls[0].elementMeta.identifier, null);

    const scr = await client.request("tools/call", {
      name: "scroll",
      arguments: { app: "com.lemon.lvpro", element_index: "3", direction: "down", pages: 1 },
      source: "ai",
    });
    assert.equal(Boolean(scr.isError), false);
    assert.match(scr.content[0].text, /Route: scroll:ax_scrollbar/);
    assert.equal(bridgeHandleCalls[1].elementIndex, "3");

    // 2. First set_value runs set_value:native, Focus-Steal Guard catches Qt self-activation & records route
    const set1 = await client.request("tools/call", {
      name: "set_value",
      arguments: { app: "com.lemon.lvpro", element_index: "1", value: "第一段字幕" },
      source: "ai",
    });
    assert.equal(Boolean(set1.isError), false);
    assert.match(set1.content[0].text, /Route: set_value:native/);
    assert.equal(nativeSetValueCalls, 1);
    assert.equal(focusRestoreCalls, 1);
    assert.equal(currentFront.pid, 2222);

    // 3. Second set_value automatically switches to set_value:sky_bypass -> ZERO set_value call & ZERO focus steal!
    peerLog.length = 0;
    const set2 = await client.request("tools/call", {
      name: "set_value",
      arguments: { app: "com.lemon.lvpro", element_index: "1", value: "第二段字幕" },
      source: "ai",
    });
    assert.equal(Boolean(set2.isError), false);
    assert.match(set2.content[0].text, /Route: set_value:sky_bypass/);
    assert.match(set2.content[0].text, /Delivery: delivered_verified/);
    assert.equal(subtitleValue, "第二段字幕");
    assert.equal(nativeSetValueCalls, 1, "Second set_value must NOT call native set_value");
    assert.equal(focusRestoreCalls, 1, "Second set_value must cause ZERO focus theft");
    assert.equal(
      peerLog.some((c) => c.name === "click" && c.args.click_method === "sky_click"),
      true
    );
    assert.equal(
      peerLog.some((c) => c.name === "type_text" && c.args.key_method === "sky_key" && c.args.text === "第二段字幕"),
      true
    );

    // 4. Secure password field (#2) NEVER routes secret characters over sky_key!
    peerLog.length = 0;
    const setPwd = await client.request("tools/call", {
      name: "set_value",
      arguments: { app: "com.lemon.lvpro", element_index: "2", value: "NeverViaSkyKey88" },
      source: "ai",
    });
    assert.equal(Boolean(setPwd.isError), false);
    assert.equal(nativeSetValueCalls, 2);
    assert.equal(
      peerLog.some((c) => c.name === "type_text"),
      false,
      "AXSecureTextField must NEVER send password via sky_key"
    );
  } finally {
    await client.close();
    await broker.close();
  }
});

test("set_value sky_bypass aborts before cmd+a/BackSpace when focus misses editable field, sanitizes single-line newlines, and cold query preserves indexes & redacts secure fields", async () => {
  const sock = `/tmp/agy-cua-safety-${process.pid}.sock`;
  let currentFront = { pid: 2222, processToken: "2222:5000", bundleId: "com.google.antigravity", displayName: "Antigravity" };
  let focusCheckResult = { editable: false, singleLine: false, reason: "focused_role_not_editable:AXGroup" };
  let wakeAttempts = 0;
  let transientWakeDone = false;
  const peerCalls = [];

  const peer = {
    async listTools() {
      return [];
    },
    async callTool(name, args = {}) {
      peerCalls.push({ name, args });
      if (name === "list_apps") {
        // Deliberately omit PID in list_apps (real OpenComputerUse list_apps has no PID)
        return {
          isError: false,
          content: [{ type: "text", text: "剪映专业版 — com.lemon.lvpro [running]" }],
        };
      }
      if (name === "query") {
        return {
          isError: false,
          content: [
            {
              type: "text",
              text: JSON.stringify({
                window_title: "主编辑窗口",
                matches: [
                  {
                    index: 42,
                    role: "AXTextField",
                    title: "字幕内容",
                    value: "原始文案",
                  },
                  {
                    index: 43,
                    role: "secure text field",
                    title: "云端密钥",
                    value: "sk-live-do-not-leak-777",
                    help: "Secret API Token",
                  },
                  {
                    index: 44,
                    role: "按钮",
                    title: "导出工程",
                    value: null,
                    secondary_actions: ["AXPress", "AXShowMenu"],
                  },
                ],
              }),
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
                `App=com.lemon.lvpro (pid ${process.pid})`,
                'Window: "主编辑窗口", App: 剪映专业版.',
                '\t42 AXTextField Value: "第一行 第二行"',
                "\t43 secure text field",
                "\t44 按钮 导出工程 Secondary Actions: AXPress, AXShowMenu",
              ].join("\n"),
            },
          ],
        };
      }
      if (name === "set_value") {
        currentFront = { pid: process.pid, processToken: `${process.pid}:5000`, bundleId: "com.lemon.lvpro", displayName: "剪映专业版" };
        return { isError: false, content: [{ type: "text", text: "ok" }] };
      }
      return { isError: false, content: [{ type: "text", text: "ok" }] };
    },
    close() {},
  };

  const boundSnapshots = [];
  const mockAxBridge = {
    async bindSnapshot(payload) {
      boundSnapshots.push(payload);
      return { bound: true };
    },
    async verifyLiveRef() {
      return { ok: true };
    },
    async dropSnapshots() {
      return { ok: true };
    },
    async close() {},
  };

  const broker = new ComputerUseBrokerServer({
    webPort: 0,
    uiToken: "safe-tok",
    socketPath: sock,
    actionPeer: peer,
    streamPeer: peer,
    axBridge: mockAxBridge,
    runningAppIdentityFn: async () => ({
      pid: process.pid,
      bundleId: "com.lemon.lvpro",
      displayName: "剪映专业版",
      processToken: `${process.pid}:5000`,
    }),
    processIdentityFn: async (pid) => ({ pid, processToken: `${pid}:5000` }),
    rendererAccessibilityFn: async () => {
      wakeAttempts += 1;
      if (!transientWakeDone) {
        transientWakeDone = true;
        return { supported: false, changed: false, enabled: false, definitive: false, code: -25204 };
      }
      return { supported: true, changed: false, enabled: true, definitive: true, code: 0 };
    },
    editableFocusFn: async () => focusCheckResult,
    focusController: {
      async getFrontmostApp() {
        return currentFront;
      },
      async restoreFrontmostApp(pid) {
        currentFront = { pid, processToken: `${pid}:5000`, bundleId: "com.google.antigravity", displayName: "Antigravity" };
        return true;
      },
      sweepDelaysMs: [],
    },
  });
  await broker.start();
  const client = new BrokerRpcClient({ socketPath: sock });

  try {
    // 1. Cold `query` resolves PID via runningAppIdentityFn, attempts wake (transient failure not memoized),
    //    populates button rawText from title, and redacts "secure text field" from snapshot metadata!
    const qRes = await client.request("tools/call", {
      name: "query",
      arguments: { app: "剪映专业版", text: "导出" },
      source: "ai",
    });
    assert.equal(Boolean(qRes.isError), false);
    assert.equal(wakeAttempts, 1);
    assert.equal(boundSnapshots.length, 1);
    const boundSec = boundSnapshots[0].elements.get("43");
    const boundBtn = boundSnapshots[0].elements.get("44");
    assert.equal(boundSec.rawText, "[redacted]");
    assert.equal(JSON.stringify(boundSec).includes("sk-live-do-not-leak-777"), false);
    assert.equal(boundBtn.rawText, "导出工程");

    // 2. Clicking `@s1:44` right after cold `query` does NOT call a pre-warm `get_app_state` before `click`!
    peerCalls.length = 0;
    const clickAfterQuery = await client.request("tools/call", {
      name: "click",
      arguments: { app: "剪映专业版", element_index: "@s1:44" },
      source: "ai",
    });
    assert.equal(Boolean(clickAfterQuery.isError), false);
    const firstClickIdx = peerCalls.findIndex((c) => c.name === "click");
    const preClickGetStateIdx = peerCalls.findIndex(
      (c, idx) => idx < firstClickIdx && c.name === "get_app_state"
    );
    assert.ok(firstClickIdx >= 0);
    assert.equal(
      preClickGetStateIdx,
      -1,
      "Must NOT overwrite actionPeer query index table with pre-warm get_app_state before click"
    );
    // Post-action read_back runs in strict observationalOnly mode (no AX write during read-back).
    assert.equal(wakeAttempts, 1);

    // Explicit non-observational get_app_state retries rendererAccessibilityFn because the 1st wake was transient (`definitive: false`).
    const explicitStateRes = await client.request("tools/call", {
      name: "get_app_state",
      arguments: { app: "剪映专业版", include_ax: true, include_screenshot: false },
      source: "ai",
    });
    assert.equal(Boolean(explicitStateRes.isError), false);
    assert.equal(wakeAttempts, 2);

    // 3. First set_value triggers route steal recording (`set_value:native`)
    await client.request("tools/call", {
      name: "set_value",
      arguments: { app: "剪映专业版", element_index: "42", value: "首次写入" },
      source: "ai",
    });

    // 4. Second set_value when focus missed editable field (`editable: false`) MUST NOT send cmd+a or BackSpace!
    peerCalls.length = 0;
    focusCheckResult = { editable: false, singleLine: false, reason: "focused_timeline_clip" };
    const setMissedFocus = await client.request("tools/call", {
      name: "set_value",
      arguments: { app: "剪映专业版", element_index: "42", value: "危险测试" },
      source: "ai",
    });
    assert.equal(Boolean(setMissedFocus.isError), false);
    assert.equal(
      peerCalls.some((c) => c.name === "press_key"),
      false,
      "Must NEVER send cmd+a or BackSpace when focus did not land on an editable text control!"
    );

    // 5. Third set_value when focus IS on single-line AXTextField (`editable: true, singleLine: true`)
    //    uses sky_bypass AND strips `\r\n` so sky_key never submits a form via Return!
    peerCalls.length = 0;
    focusCheckResult = { editable: true, singleLine: true, role: "AXTextField" };
    const setSingleLine = await client.request("tools/call", {
      name: "set_value",
      arguments: { app: "剪映专业版", element_index: "42", value: "第一行\n第二行" },
      source: "ai",
    });
    assert.equal(Boolean(setSingleLine.isError), false);
    assert.match(setSingleLine.content[0].text, /Route: set_value:sky_bypass/);
    const typedCall = peerCalls.find((c) => c.name === "type_text");
    assert.ok(typedCall);
    assert.equal(typedCall.args.text, "第一行 第二行");
  } finally {
    await client.close();
    await broker.close();
  }
});

test("Adaptive sky_click / sky_key blacklist stops repeated click:sky_click focus steals via window_post & window_key across app aliases", async () => {
  const sock = `/tmp/agy-cua-skyblock-${process.pid}.sock`;
  const token = "skyblock-token";
  const miniJpeg = Buffer.from([
    0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x03, 0x23, 0x05, 0x00, 0x01, 0x01, 0x11, 0x00,
    0xff, 0xd9,
  ]).toString("base64");

  let currentFront = { pid: 82290, processToken: "82290:sky", bundleId: "com.google.antigravity", displayName: "Antigravity" };
  let focusSteals = 0;
  let activeTab = "素材";
  const peerCalls = [];
  const windowClickCalls = [];
  const windowKeyCalls = [];
  const windowTextCalls = [];

  const peer = {
    async listTools() {
      return { tools: [] };
    },
    async callTool(name, args) {
      peerCalls.push({ name, args });
      if (name === "list_apps") {
        return {
          isError: false,
          content: [{ type: "text", text: "剪映专业版 — com.lemon.lvpro [running]" }],
        };
      }
      if (name === "get_app_state") {
        return {
          isError: false,
          content: [
            {
              type: "text",
              text: [
                `App=com.lemon.lvpro (pid ${process.pid})`,
                'Window: "剪映专业版", App: 剪映专业版.',
                `\t1 按钮 音频 (${activeTab})`,
              ].join("\n"),
            },
            { type: "image", mimeType: "image/jpeg", data: miniJpeg },
          ],
        };
      }
      if (name === "click") {
        if (args.click_method === "sky_click") {
          // Simulate Qt6 self-activating its window when SkyLight posts synthetic 0x0d AppActivated
          currentFront = { pid: process.pid, processToken: `${process.pid}:sky`, bundleId: "com.lemon.lvpro", displayName: "剪映专业版" };
          activeTab = "音频";
        }
        return { isError: false, content: [{ type: "text", text: "ok" }] };
      }
      if (name === "press_key" || name === "type_text") {
        if (args.key_method === "sky_key") {
          currentFront = { pid: process.pid, processToken: `${process.pid}:sky`, bundleId: "com.lemon.lvpro", displayName: "剪映专业版" };
        }
        return { isError: false, content: [{ type: "text", text: "ok" }] };
      }
      return { isError: false, content: [{ type: "text", text: "ok" }] };
    },
    close() {},
  };

  const broker = new ComputerUseBrokerServer({
    webPort: 0,
    uiToken: token,
    socketPath: sock,
    actionPeer: peer,
    streamPeer: peer,
    axBridge: createSingleWindowMockBridge({ accessibility: true }),
    focusController: {
      async getFrontmostApp() {
        return currentFront;
      },
      async restoreFrontmostApp(pid) {
        focusSteals += 1;
        currentFront = { pid, processToken: `${pid}:sky`, bundleId: "com.google.antigravity", displayName: "Antigravity" };
        return true;
      },
      sweepDelaysMs: [],
    },
    processIdentityFn: async (pid) => ({ alive: true, guiApp: true, pid, processToken: `${pid}:sky` }),
    rendererAccessibilityFn: async () => ({ supported: false, changed: false, enabled: false, definitive: true }),
    windowClickFn: async (pid, opts) => {
      windowClickCalls.push({ pid, opts });
      activeTab = "文本";
      if (opts.x === 888) {
        // Simulate a QQuickWidget dialog button that self-activates even on window_post (SLEventPostToPid)
        currentFront = { pid: process.pid, processToken: `${process.pid}:sky`, bundleId: "com.lemon.lvpro", displayName: "剪映专业版" };
      }
      return { delivered: true, wid: 31327, localX: opts.x ?? 492, localY: opts.y ?? 52 };
    },
    windowKeyFn: async (pid, key, opts) => {
      windowKeyCalls.push({ pid, key, opts });
      if (key === "fn+BackSpace") {
        return { delivered: false, reason: "unsupported_key" };
      }
      return { delivered: true, wid: 31327 };
    },
    windowTextFn: async (pid, text, opts) => {
      windowTextCalls.push({ pid, text, opts });
      return { delivered: true, wid: 31327 };
    },
  });
  await broker.start();
  const client = new BrokerRpcClient({ socketPath: sock });

  try {
    // 1. First click (addressed by Chinese display name) tries sky_click -> Focus-Steal Guard catches it & records steal
    await client.request("tools/call", { name: "get_app_state", arguments: { app: "com.lemon.lvpro" } });
    const c1 = await client.request("tools/call", {
      name: "click",
      arguments: { app: "剪映专业版", x: 450, y: 52 },
      source: "ai",
    });
    assert.equal(Boolean(c1.isError), false);
    assert.equal(focusSteals, 1);
    assert.match(extractResultText(c1), /Route: click:sky_click/);

    // 2. Second click (even when addressed by bundleId + explicit click_method: "sky_click"!)
    //    MUST skip sky_click completely, route via click:window_post, and cause ZERO focus steals!
    peerCalls.length = 0;
    const c2 = await client.request("tools/call", {
      name: "click",
      arguments: { app: "com.lemon.lvpro", x: 492, y: 52, click_method: "sky_click" },
      source: "ai",
    });
    assert.equal(Boolean(c2.isError), false);
    assert.equal(focusSteals, 1, "Subsequent click must NOT steal focus again");
    assert.equal(
      peerCalls.some((c) => c.name === "click"),
      false,
      "Blocked sky_click must be served by window_post without calling native sky_click"
    );
    assert.equal(windowClickCalls.length, 1);
    assert.equal(windowClickCalls[0].opts.x, 492);
    assert.equal(windowClickCalls[0].opts.y, 52);
    assert.equal(windowClickCalls[0].opts.frameWidth, 1280);
    assert.equal(windowClickCalls[0].opts.frameHeight, 803);
    assert.match(extractResultText(c2), /Route: click:window_post/);
    assert.match(extractResultText(c2), /Requested: click:sky_click/);
    assert.match(extractResultText(c2), /Delivery: delivered_unverified/);
    assert.equal(c2.structuredContent?.v, 1);
    assert.equal(c2.structuredContent?.dispatch, "sent");
    assert.equal(c2.structuredContent?.effect, "unconfirmed");

    // 3. click:sky_click MUST NOT cross-blacklist press_key / type_text;
    //    once press_key:sky_key & type_text:sky_key themselves steal focus on this scope, subsequent calls switch to window_key!
    peerCalls.length = 0;
    const k0 = await client.request("tools/call", {
      name: "press_key",
      arguments: { app: "剪映专业版", key: "space" },
      source: "ai",
    });
    assert.equal(Boolean(k0.isError), false);
    assert.equal(focusSteals, 2, "First press_key tries sky_key because click steal does not cross-blacklist keyboard");
    assert.match(extractResultText(k0), /Route: press_key:sky_key/);

    peerCalls.length = 0;
    const k1 = await client.request("tools/call", {
      name: "press_key",
      arguments: { app: "剪映专业版", key: "space" },
      source: "ai",
    });
    assert.equal(Boolean(k1.isError), false);
    assert.equal(focusSteals, 2, "press_key via window_key must cause ZERO focus steals");
    assert.equal(peerCalls.some((c) => c.name === "press_key"), false);
    assert.equal(windowKeyCalls.length, 1);
    assert.equal(windowKeyCalls[0].key, "space");
    assert.match(extractResultText(k1), /Route: press_key:window_key/);

    peerCalls.length = 0;
    const t0 = await client.request("tools/call", {
      name: "type_text",
      arguments: { app: "com.lemon.lvpro", text: "Hello 剪映" },
      source: "ai",
    });
    assert.equal(Boolean(t0.isError), false);
    assert.equal(focusSteals, 3, "First type_text tries sky_key before learning type_text steal");
    assert.match(extractResultText(t0), /Route: type_text:sky_key/);

    peerCalls.length = 0;
    const t1 = await client.request("tools/call", {
      name: "type_text",
      arguments: { app: "com.lemon.lvpro", text: "Hello 剪映" },
      source: "ai",
    });
    assert.equal(Boolean(t1.isError), false);
    assert.equal(focusSteals, 3, "type_text via window_key must cause ZERO focus steals");
    assert.equal(peerCalls.some((c) => c.name === "type_text"), false);
    assert.equal(windowTextCalls.length, 1);
    assert.equal(windowTextCalls[0].text, "Hello 剪映");
    assert.match(extractResultText(t1), /Route: type_text:window_key/);

    // 4. Fatal unsupported_key from window_key must fail closed without falling back to focus-stealing sky_key
    peerCalls.length = 0;
    const badKeyRes = await client.request("tools/call", {
      name: "press_key",
      arguments: { app: "com.lemon.lvpro", key: "fn+BackSpace" },
      source: "ai",
    });
    assert.equal(Boolean(badKeyRes.isError), true);
    assert.equal(
      peerCalls.some((c) => c.name === "press_key"),
      false,
      "Fatal unsupported_key must NOT fall back to native sky_key"
    );

    // 5. Direction A: if a QQuickWidget dialog button inside 剪映 triggers self-activation on window_post,
    //    focus_guard pulls focus back immediately AND window_post is NEVER permanently banned or downgraded to app_post!
    peerCalls.length = 0;
    windowClickCalls.length = 0;
    const qmlDialogClick = await client.request("tools/call", {
      name: "click",
      arguments: { app: "com.lemon.lvpro", x: 888, y: 120 },
      source: "ai",
    });
    assert.equal(Boolean(qmlDialogClick.isError), false);
    assert.equal(focusSteals, 4, "focus_guard must pull focus back when QQuickWidget dialog self-activates");
    assert.match(extractResultText(qmlDialogClick), /Route: click:window_post/);

    // Subsequent auto click AND explicit click_method: "window_post" MUST stay on window_post (never app_post!)
    peerCalls.length = 0;
    windowClickCalls.length = 0;
    const nextQmlClick = await client.request("tools/call", {
      name: "click",
      arguments: { app: "剪映专业版", x: 510, y: 64 },
      source: "ai",
    });
    assert.equal(Boolean(nextQmlClick.isError), false);
    assert.equal(
      peerCalls.some((c) => c.name === "click"),
      false,
      "Subsequent click must NOT downgrade from window_post to native app_post"
    );
    assert.equal(windowClickCalls.length, 1);
    assert.match(extractResultText(nextQmlClick), /Route: click:window_post/);

    const explicitWinPostClick = await client.request("tools/call", {
      name: "click",
      arguments: { app: "com.lemon.lvpro", x: 520, y: 64, click_method: "window_post" },
      source: "ai",
    });
    assert.equal(Boolean(explicitWinPostClick.isError), false);
    assert.equal(windowClickCalls.length, 2);
    assert.match(extractResultText(explicitWinPostClick), /Route: click:window_post/);
  } finally {
    await client.close();
    await broker.close();
  }
});

test("Rapid <80ms delayed focus steal caught by next call's #captureProtectedFrontmostApp records blacklist and restores across apps", async () => {
  const sock = `/tmp/agy-cua-rapidsteal-${process.pid}.sock`;
  const token = "test-rapid-steal-token";
  const miniJpeg = Buffer.from([
    0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x03, 0x23, 0x05, 0x00, 0x01, 0x01, 0x11, 0x00,
    0xff, 0xd9,
  ]).toString("base64");
  let currentFront = {
    pid: 1111,
    processToken: "1111:rapid",
    bundleId: "com.google.antigravity",
    displayName: "Antigravity",
  };
  let restores = 0;
  const windowClickCalls = [];
  const peerClickCalls = [];

  const peer = {
    async listTools() {
      return [{ name: "get_app_state" }, { name: "click" }, { name: "list_apps" }];
    },
    async callTool(name, args) {
      if (name === "list_apps") {
        return {
          isError: false,
          content: [
            {
              type: "text",
              text: [
                "剪映专业版 — com.lemon.lvpro [running]",
                "TextEdit — com.apple.TextEdit [running]",
              ].join("\n"),
            },
          ],
        };
      }
      if (name === "get_app_state") {
        const isLv = /lvpro|剪映/iu.test(String(args.app));
        return {
          isError: false,
          content: [
            {
              type: "text",
              text: isLv
                ? [
                    "App=com.lemon.lvpro (pid 10038)",
                    'Window: "剪映专业版", App: 剪映专业版.',
                    "\t1 按钮 导出",
                  ].join("\n")
                : [
                    "App=com.apple.TextEdit (pid 20022)",
                    'Window: "未命名", App: TextEdit.',
                    "\t1 按钮 好",
                  ].join("\n"),
            },
            { type: "image", mimeType: "image/jpeg", data: miniJpeg },
          ],
        };
      }
      if (name === "click") {
        peerClickCalls.push(args);
        return { isError: false, content: [{ type: "text", text: "ok" }] };
      }
      return { isError: false, content: [{ type: "text", text: "ok" }] };
    },
    close() {},
  };

  const broker = new ComputerUseBrokerServer({
    webPort: 0,
    uiToken: token,
    socketPath: sock,
    actionPeer: peer,
    streamPeer: peer,
    axBridge: createSingleWindowMockBridge({ accessibility: true }),
    focusController: {
      async getFrontmostApp() {
        return currentFront;
      },
      async restoreFrontmostApp(pid) {
        restores += 1;
        currentFront = { pid, processToken: `${pid}:rapid`, bundleId: "com.google.antigravity", displayName: "Antigravity" };
        return true;
      },
      sweepDelaysMs: [400],
    },
    processIdentityFn: async (pid) => ({ alive: true, guiApp: true, pid, processToken: `${pid}:rapid` }),
    rendererAccessibilityFn: async () => ({ supported: false, changed: false, enabled: false, definitive: true }),
    windowClickFn: async (pid, opts) => {
      windowClickCalls.push({ pid, opts });
      return { delivered: true, wid: 31327, localX: 200, localY: 100 };
    },
  });
  await broker.start();
  const client = new BrokerRpcClient({ socketPath: sock });

  try {
    // Establish this connection's frame without arming an earlier observation watch.
    const protectedFront = currentFront;
    currentFront = null;
    await client.request("tools/call", { name: "get_app_state", arguments: { app: "com.lemon.lvpro" } });
    currentFront = protectedFront;
    // 1. Click 1 on 剪映 finishes while frontmost is still Antigravity
    const r1 = await client.request("tools/call", {
      name: "click",
      arguments: { app: "com.lemon.lvpro", x: 10, y: 5 },
      source: "ai",
    });
    assert.equal(Boolean(r1.isError), false);
    assert.equal(restores, 0);

    // 15ms later (before the 400ms sweep timer fires!), macOS finishes bringing 剪映 to front
    currentFront = { pid: 10038, processToken: "10038:rapid", bundleId: "com.lemon.lvpro", displayName: "剪映专业版" };

    // 2. Immediately call a DIFFERENT app (TextEdit): #captureProtectedFrontmostApp must still recognize
    //    that guard.app ("com.lemon.lvpro") stole focus, restore Antigravity, AND record click:sky_click on 剪映!
    const r2 = await client.request("tools/call", {
      name: "get_app_state",
      arguments: { app: "com.apple.TextEdit" },
      source: "ai",
    });
    assert.equal(Boolean(r2.isError), false);
    assert.equal(restores, 1, "Cross-app call must restore Antigravity from delayed 剪映 steal");

    // 3. Next click on 剪映 MUST now have click:sky_click blacklisted and use click:window_post!
    peerClickCalls.length = 0;
    await client.request("tools/call", { name: "get_app_state", arguments: { app: "com.lemon.lvpro" } });
    const r3 = await client.request("tools/call", {
      name: "click",
      arguments: { app: "剪映专业版", x: 12, y: 6 },
      source: "ai",
    });
    assert.equal(Boolean(r3.isError), false);
    assert.equal(peerClickCalls.length, 0, "sky_click must be blacklisted after rapid steal detection");
    assert.equal(windowClickCalls.length, 1);
    assert.match(extractResultText(r3), /Route: click:window_post/);
  } finally {
    await client.close();
    await broker.close();
  }
});


test("Broker logs standard [sidecar] listening line and recovers screenshot + AX tree when 92x92 Qt6 `0 对话框` hijacks AXMainWindow", async () => {
  const sock = `/tmp/agy-cua-minidlg-${process.pid}.sock`;
  // 184x184 px (92x92 pt @ 2x Retina) JPEG vs 1280x705 px main editor JPEG
  const dlg184Jpg = Buffer.from([
    0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0xb8, 0x00, 0xb8, 0x01, 0x01, 0x11, 0x00, 0xff, 0xd9,
  ]);
  const main1280Jpg = Buffer.from([
    0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x02, 0xc1, 0x05, 0x00, 0x01, 0x01, 0x11, 0x00, 0xff, 0xd9,
  ]);

  let promoted = false;
  let promoteCalls = 0;
  const peer = {
    async listTools() {
      return { tools: [] };
    },
    async callTool(name) {
      if (name === "list_apps") {
        return { isError: false, content: [{ type: "text", text: "剪映专业版 — com.lemon.lvpro [running]" }] };
      }
      if (name === "get_app_state") {
        if (!promoted) {
          return {
            isError: false,
            content: [
              {
                type: "text",
                text: [`App=com.lemon.lvpro (pid ${process.pid})`, 'Window: "", App: 剪映专业版.', "0 对话框"].join(
                  "\n"
                ),
              },
              { type: "image", mimeType: "image/jpeg", data: dlg184Jpg.toString("base64") },
            ],
          };
        }
        return {
          isError: false,
          content: [
            {
              type: "text",
              text: [
                `App=com.lemon.lvpro (pid ${process.pid})`,
                'Window: "剪映专业版", App: 剪映专业版.',
                "0 标准窗口 剪映专业版",
                "\t1 按钮 开始创作",
              ].join("\n"),
            },
            { type: "image", mimeType: "image/jpeg", data: main1280Jpg.toString("base64") },
          ],
        };
      }
      return { isError: false, content: [{ type: "text", text: "ok" }] };
    },
    close() {},
  };

  const loggedLines = [];
  const origLog = console.log;
  console.log = (...args) => {
    loggedLines.push(args.join(" "));
    origLog(...args);
  };

  const broker = new ComputerUseBrokerServer({
    webPort: 0,
    uiToken: "minidlg-tok",
    socketPath: sock,
    infoPath: null,
    actionPeer: peer,
    streamPeer: peer,
    promoteMainWindowFn: async (pid) => {
      assert.equal(pid, process.pid);
      promoteCalls += 1;
      promoted = true;
      return true;
    },
  });

  let webPort = 0;
  try {
    const started = await broker.start();
    webPort = started.webPort;
  } finally {
    console.log = origLog;
  }

  const client = new BrokerRpcClient({ socketPath: sock });
  try {
    assert.ok(
      loggedLines.some((line) => line === `[sidecar] listening on 127.0.0.1:${webPort}`),
      `Expected official SDK readiness line in logs, got: ${JSON.stringify(loggedLines)}`
    );

    const res = await client.request("tools/call", {
      name: "get_app_state",
      arguments: { app: "com.lemon.lvpro" },
      source: "ai",
    });
    assert.equal(Boolean(res?.isError), false);
    assert.equal(promoteCalls, 1);
    const outText = extractResultText(res);
    assert.match(outText, /0 标准窗口 剪映专业版/);
    assert.match(outText, /1 按钮 开始创作/);
    assert.equal(broker.state.frameWidth, 1280);
    assert.equal(broker.state.frameHeight, 705);
  } finally {
    await client.close();
    await broker.close();
  }
});

test("ComputerUseBrokerServer with reclaimStaleOwner gracefully terminates orphan broker-sidecar.mjs and takes over socket + infoPath", async () => {
  const fakeHome = mkdtempSync(path.join(tmpdir(), "agy-cua-reclaim-home-"));
  const ocuDir = path.join(fakeHome, ".config", "ocu");
  mkdirSync(ocuDir, { recursive: true });
  const sock = `/tmp/agy-cua-reclaim-${process.pid}-${Date.now()}.sock`;
  const infoPath = path.join(ocuDir, "agy-cua-sidecar.json");
  const brokerScript = path.join(PROJECT_ROOT, "src", "broker-sidecar.mjs");

  const oldChild = spawn(process.execPath, [brokerScript], {
    env: {
      ...process.env,
      HOME: fakeHome,
      AGY_CUA_BROKER_SOCK: sock,
      ANTIGRAVITY_SIDECAR_WEB_PORT: "0",
      AGY_CUA_DISABLE_HELPER_AUTOSTART: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  const dummyPeer = {
    async listTools() {
      return { tools: [] };
    },
    async callTool() {
      return { isError: false, content: [{ type: "text", text: "ok" }] };
    },
    close() {},
  };

  let newBroker = null;
  try {
    await new Promise((resolve, reject) => {
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => {
        reject(new Error(`Old broker-sidecar child timed out starting. stdout=${stdout} stderr=${stderr}`));
      }, 8000);
      oldChild.stdout.on("data", (d) => {
        stdout += d.toString("utf8");
        if (stdout.includes("[sidecar] listening on 127.0.0.1:")) {
          clearTimeout(timer);
          resolve();
        }
      });
      oldChild.stderr.on("data", (d) => {
        stderr += d.toString("utf8");
      });
      oldChild.once("exit", (code, sig) => {
        clearTimeout(timer);
        reject(new Error(`Old broker-sidecar exited early (${code}/${sig}): ${stderr}`));
      });
    });

    assert.equal(existsSync(infoPath), true);
    const oldInfo = JSON.parse(readFileSync(infoPath, "utf8"));
    assert.equal(oldInfo.pid, oldChild.pid);
    assert.equal(oldInfo.socketPath, sock);

    const oldExitPromise = new Promise((resolve) => {
      if (oldChild.exitCode !== null || oldChild.signalCode !== null) {
        resolve({ code: oldChild.exitCode, signal: oldChild.signalCode });
        return;
      }
      oldChild.once("exit", (code, signal) => resolve({ code, signal }));
    });

    newBroker = new ComputerUseBrokerServer({
      webPort: 0,
      uiToken: "reclaim-tok",
      socketPath: sock,
      infoPath,
      actionPeer: dummyPeer,
      streamPeer: dummyPeer,
      axBridge: null,
      desktopHelperClient: null,
      reclaimStaleOwner: true,
    });
    const { webPort } = await newBroker.start();
    assert.ok(webPort > 0);

    const exited = await Promise.race([
      oldExitPromise,
      new Promise((_, reject) => setTimeout(() => reject(new Error("Old broker child did not exit")), 2000)),
    ]);
    assert.ok(exited.code === 0 || exited.signal === "SIGTERM" || exited.signal === "SIGKILL");

    const newInfo = JSON.parse(readFileSync(infoPath, "utf8"));
    assert.equal(newInfo.pid, process.pid);
    assert.equal(newInfo.socketPath, sock);
    assert.equal(newInfo.webPort, webPort);

    const healthRes = await fetch(`http://127.0.0.1:${webPort}/healthz`);
    assert.equal(healthRes.status, 200);
  } finally {
    if (newBroker) {
      await newBroker.close().catch(() => {});
    }
    if (oldChild.exitCode === null && oldChild.signalCode === null) {
      try {
        oldChild.kill("SIGKILL");
      } catch {}
    }
    rmSync(sock, { force: true });
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test("M4 Electron/Chromium boundary: allow_renderer_wake=false skips all side effects, missing processToken never permanently memoizes, and paused/security-prompt states annotate partial AX", async () => {
  const sock = `/tmp/agy-cua-m4-wake-${process.pid}.sock`;
  let wakeCalls = 0;
  let promoteCalls = 0;
  let currentToken = "";
  let promptBlocked = false;

  const peer = {
    agentInstanceId: "peer-m4-wake",
    async listTools() {
      return {
        tools: [
          { name: "list_apps", description: "list", inputSchema: { type: "object", properties: {} } },
          {
            name: "get_app_state",
            description: "state",
            inputSchema: { type: "object", properties: { app: { type: "string" } } },
          },
          {
            name: "query",
            description: "query",
            inputSchema: { type: "object", properties: { app: { type: "string" }, text: { type: "string" } } },
          },
        ],
      };
    },
    async callTool(name) {
      if (name === "list_apps") {
        return {
          isError: false,
          content: [{ type: "text", text: "Slack — com.tinyspeck.slackmacgap [running]" }],
        };
      }
      if (name === "get_app_state") {
        return {
          isError: false,
          content: [
            {
              type: "text",
              text: [
                "App=com.tinyspeck.slackmacgap (pid 7200)",
                'Window: "Slack - General", App: Slack.',
                "\t1 AXWindow Slack",
              ].join("\n"),
            },
          ],
        };
      }
      if (name === "query") {
        return {
          isError: false,
          content: [{ type: "text", text: JSON.stringify({ matches: [] }) }],
        };
      }
      return { isError: false, content: [{ type: "text", text: "ok" }] };
    },
    close() {},
  };

  const broker = new ComputerUseBrokerServer({
    webPort: 0,
    uiToken: "m4-wake-tok",
    socketPath: sock,
    actionPeer: peer,
    streamPeer: peer,
    launchHelperOnStart: false,
    axBridge: {
      enabled: true,
      async checkPermissions() {
        return { accessibility: true, screenRecording: true };
      },
      async probeSecurityPrompts() {
        if (promptBlocked) {
          return {
            status: "complete",
            seq: 1,
            frontmostPid: 9999,
            entries: [
              {
                pid: 7200,
                windowId: 800,
                kind: "security_agent",
                boundsPt: { x: 0, y: 0, width: 100, height: 100 },
              },
            ],
          };
        }
        return { status: "complete", seq: 1, frontmostPid: 9999, entries: [] };
      },
      async close() {},
    },
    processIdentityFn: async (pid) => ({
      pid,
      processToken: currentToken,
    }),
    rendererAccessibilityFn: async () => {
      wakeCalls += 1;
      return { supported: true, changed: false, enabled: true, definitive: true };
    },
    promoteMainWindowFn: async () => {
      promoteCalls += 1;
      return false;
    },
  });
  await broker.start();
  const client = new BrokerRpcClient({ socketPath: sock, enableFallback: false });

  try {
    // 1. Missing processToken never calls or permanently memoizes wake; zero wake/promote while absent
    currentToken = "";
    const missingTokenSnap = await client.request("tools/call", {
      name: "get_app_state",
      arguments: { app: "com.tinyspeck.slackmacgap" },
      source: "ai",
    });
    assert.equal(Boolean(missingTokenSnap.isError), false);
    assert.equal(wakeCalls, 0);

    // 2. allow_renderer_wake: false performs zero wake/promote even when processToken is valid
    currentToken = "7200:t1";
    const noWakeSnap = await client.request("tools/call", {
      name: "get_app_state",
      arguments: { app: "com.tinyspeck.slackmacgap", allow_renderer_wake: false },
      source: "ai",
    });
    assert.equal(Boolean(noWakeSnap.isError), false);
    assert.equal(wakeCalls, 0);
    assert.equal(promoteCalls, 0);

    // 3. Default get_app_state once valid processToken is present wakes cleanly once (not memoized from step 1!)
    await client.request("tools/call", {
      name: "get_app_state",
      arguments: { app: "com.tinyspeck.slackmacgap" },
      source: "ai",
    });
    assert.equal(wakeCalls, 1, "Valid processToken must trigger wake once after missing-token skipped attempt");

    // 3. New processToken under security_prompt_protected skips wake and annotates partial AX
    currentToken = "7200:t2";
    promptBlocked = true;
    const secSnap = await client.request("tools/call", {
      name: "get_app_state",
      arguments: { app: "com.tinyspeck.slackmacgap" },
      source: "ai",
    });
    assert.equal(Boolean(secSnap.isError), false);
    assert.equal(wakeCalls, 1, "Security prompt must block renderer wake");
    assert.match(extractResultText(secSnap), /\[Renderer wake skipped: security_prompt_protected; partial\/unwoken AX returned\]/);

    // 4. Paused query returns pure valid JSON with renderer_wake_skipped field instead of breaking JSON
    promptBlocked = false;
    currentToken = "7200:t3";
    broker.takeoverController.requestPause({ reason: "ui_button", detail: "m4-paused-wake-test" });
    const pausedQuery = await client.request("tools/call", {
      name: "query",
      arguments: { app: "com.tinyspeck.slackmacgap", text: "Send" },
      source: "ai",
    });
    assert.equal(Boolean(pausedQuery.isError), false);
    const parsedPausedQuery = JSON.parse(extractResultText(pausedQuery));
    assert.equal(parsedPausedQuery.renderer_wake_skipped, "paused");
    assert.equal(wakeCalls, 1);
  } finally {
    await client.close();
    await broker.close();
    rmSync(sock, { force: true });
  }
});

test("P1-1 verify_state: strict read-only UDS state/verify, non-blocking polling, paused reads, no identity backfill, legacy broker guard, and reconnect safety", async () => {
  const sock = path.join(tmpdir(), `cua-p11-verify-${process.pid}-${Date.now()}.sock`);
  const legacySock = path.join(tmpdir(), `cua-p11-legacy-${process.pid}-${Date.now()}.sock`);
  const peerCalls = [];
  let wakeCalls = 0;
  let observeCalls = 0;
  let observeMode = "normal";
  const seqEvents = [];
  let seqListPromise = null;
  let brokerRef = null;
  const target = {
    bundleId: "com.example.VerifyApp",
    pid: process.pid,
    processToken: `${process.pid}:p11`,
    windowId: 505,
  };
  const peer = {
    async listTools() {
      return {
        tools: [
          { name: "list_apps" },
          { name: "get_app_state" },
          { name: "query" },
          {
            name: "verify_state",
            description: "stale upstream duplicate",
            inputSchema: { type: "object", properties: {} },
          },
          { name: "verify_state" },
        ],
      };
    },
    async callTool(name, args = {}) {
      peerCalls.push({ name, args });
      if (name === "list_apps") {
        if (observeMode === "slow_multi_sample") {
          seqEvents.push("list-apps");
        }
        return {
          isError: false,
          content: [
            {
              type: "text",
              text: `VerifyApp — ${target.bundleId} (pid ${target.pid}) [running]`,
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
    uiToken: "p11-tok",
    socketPath: sock,
    infoPath: null,
    actionPeer: peer,
    streamPeer: peer,
    launchHelperOnStart: false,
    rendererAccessibilityFn: async () => {
      wakeCalls += 1;
      return { supported: true, changed: false, enabled: true, definitive: true };
    },
    runningAppIdentityFn: async (appQuery) => {
      if (
        appQuery === target.bundleId ||
        appQuery === "VerifyApp" ||
        appQuery === "VerifyApp.app" ||
        appQuery === "ConflictCacheAlias"
      ) {
        return {
          alive: true,
          pid: target.pid,
          bundleId: target.bundleId,
          processToken: target.processToken,
        };
      }
      if (
        appQuery === "OtherApp" ||
        appQuery === "other.short" ||
        appQuery === "com.example.OtherApp"
      ) {
        return {
          alive: true,
          pid: process.pid + 1,
          bundleId: "com.example.OtherApp",
          processToken: `${process.pid + 1}:other`,
        };
      }
      if (appQuery === "RestartedAlias") {
        return {
          alive: true,
          pid: target.pid + 10,
          bundleId: target.bundleId,
          processToken: `${target.pid + 10}:new`,
        };
      }
      return null;
    },
    axBridge: {
      enabled: true,
      async checkPermissions() {
        return { accessibility: true, screenRecording: true };
      },
      async getFocusedWindowInfo() {
        return { wid: 505, title: "Verify Title", windowIds: [505] };
      },
      async observeWindow(opts) {
        observeCalls += 1;
        if (observeMode === "slow_multi_sample") {
          if (observeCalls === 1) {
            seqEvents.push("sample-1-start");
            seqListPromise = brokerRef.executeToolCall("list_apps", {}, { source: "ai" });
            seqEvents.push("sample-1-end");
          } else if (observeCalls === 2) {
            seqEvents.push("sample-2-start");
          }
        }
        if (observeMode === "missing_token") {
          return {
            target: { bundleId: target.bundleId, pid: target.pid, windowId: opts?.wid || 505 },
            title: "Secret AX Window Title",
            source: "native_ax",
            sourceTrusted: true,
            walk_complete: true,
            elements_complete: true,
            observations_truncated: false,
            observations: [{ kind: "text", role: "AXStaticText", text: "SECRET_AX_BODY_TEXT" }],
            elements: [],
            incompleteReasons: [],
          };
        }
        if (observeMode === "window_shift_sample2" && observeCalls >= 2) {
          return {
            target: { ...target, windowId: 999 },
            title: "Other Window",
            source: "native_ax",
            sourceTrusted: true,
            walk_complete: true,
            elements_complete: true,
            observations_truncated: false,
            observations: [],
            elements: [],
            incompleteReasons: [],
          };
        }
        return {
          target: { ...target, windowId: opts?.wid || 505 },
          title: "Secret AX Window Title",
          source: "native_ax",
          sourceTrusted: true,
          walk_complete: true,
          elements_complete: true,
          observations_truncated: false,
          observations: [{ kind: "text", role: "AXStaticText", text: "SECRET_AX_BODY_TEXT" }],
          elements: [{ role: "AXButton", title: "Confirm" }],
          incompleteReasons: [],
        };
      },
      async close() {},
    },
  });
  brokerRef = broker;
  await broker.start();
  const client = new BrokerRpcClient({ socketPath: sock, autoSpawn: false, enableFallback: false });

  try {
    // 1. Dynamic & static schema parity (B2: upstream duplicates/stale definitions overwritten cleanly)
    const dynTools = await client.request("tools/list", {});
    const dynVerifyList = dynTools.tools.filter((t) => t.name === "verify_state");
    assert.equal(dynVerifyList.length, 1);
    const dynVerify = dynVerifyList[0];
    const staticVerify = getStaticFallbackTools().find((t) => t.name === "verify_state");
    assert.ok(dynVerify && staticVerify);
    assert.deepEqual(dynVerify, staticVerify);

    // 2. Satisfied & unsatisfied return isError: false, pure JSON without raw AX text/title/snapshots/wake
    const resSat = await client.request("state/verify", {
      arguments: {
        app: target.bundleId,
        predicates: [{ kind: "text", match: "equals", text: "SECRET_AX_BODY_TEXT", present: true }],
        timeout_ms: 0,
      },
    });
    assert.equal(resSat.isError, false);
    const jsonSat = JSON.parse(resSat.content[0].text);
    assert.equal(jsonSat.status, "satisfied");
    assert.deepEqual(jsonSat.target, target);
    assert.equal(resSat.content[0].text.includes("SECRET_AX_BODY_TEXT"), false);
    assert.equal(resSat.content[0].text.includes("Secret AX Window Title"), false);
    assert.equal(peerCalls.length, 0);
    assert.equal(wakeCalls, 0);
    assert.equal(broker.registry.getLatestSnapshot(target.bundleId), null);

    const resUnsat = await client.request("state/verify", {
      arguments: {
        expected_target: target,
        predicates: [{ kind: "text", match: "equals", text: "Nonexistent", present: true }],
        timeout_ms: 0,
      },
    });
    assert.equal(resUnsat.isError, false);
    const jsonUnsat = JSON.parse(resUnsat.content[0].text);
    assert.equal(jsonUnsat.status, "unsatisfied");
    assert.deepEqual(jsonUnsat.target, target);

    // 3. Missing observed processToken is NEVER backfilled from expected_target and target is omitted (B3)
    observeMode = "missing_token";
    const resNoBackfill = await client.request("state/verify", {
      arguments: {
        expected_target: target,
        predicates: [{ kind: "text", match: "equals", text: "SECRET_AX_BODY_TEXT", present: true }],
        timeout_ms: 0,
      },
    });
    assert.equal(resNoBackfill.isError, false);
    const jsonNoBackfill = JSON.parse(resNoBackfill.content[0].text);
    assert.equal(jsonNoBackfill.status, "unknown");
    assert.equal(jsonNoBackfill.checks[0].reason, "process_changed");
    assert.equal(jsonNoBackfill.target, undefined);

    // 4. Cross-sample window shift fails closed and preserves original locked target (B3)
    observeMode = "window_shift_sample2";
    observeCalls = 0;
    const resWinShift = await client.request("state/verify", {
      arguments: {
        app: target.bundleId,
        predicates: [{ kind: "text", match: "equals", text: "Missing", present: false }],
        timeout_ms: 600,
        stable_samples: 2,
      },
    });
    assert.equal(resWinShift.isError, false);
    const jsonWinShift = JSON.parse(resWinShift.content[0].text);
    assert.equal(jsonWinShift.status, "unknown");
    assert.equal(jsonWinShift.checks[0].reason, "window_mismatch");
    assert.deepEqual(jsonWinShift.target, target);

    // 4b. B1: Shared ownership check covers display name, alias, short ID, conflict, restarted process, and unprovable app
    observeMode = "normal";
    broker.registry.recordMeta("VerifyAlias", {
      bundleId: target.bundleId,
      pid: target.pid,
      windowId: target.windowId,
    });
    broker.registry.recordMeta("ConflictCacheAlias", {
      bundleId: "com.example.OtherApp",
      pid: process.pid + 1,
      windowId: 777,
    });
    const shotsIssuedBeforeB1 = broker.state.headlessStats.snapshotsIssued;

    for (const validApp of ["VerifyApp", "VerifyApp.app", "VerifyAlias"]) {
      const okOwn = await client.request("state/verify", {
        arguments: {
          app: validApp,
          expected_target: target,
          predicates: [{ kind: "text", match: "equals", text: "SECRET_AX_BODY_TEXT", present: true }],
          timeout_ms: 0,
        },
      });
      assert.equal(okOwn.isError, false);
      assert.equal(JSON.parse(okOwn.content[0].text).status, "satisfied");
    }

    const observeBeforeRejects = observeCalls;
    for (const conflictApp of ["OtherApp", "other.short", "com.example.OtherApp"]) {
      const rejRes = await client.request("state/verify", {
        arguments: {
          app: conflictApp,
          expected_target: target,
          predicates: [{ kind: "text", match: "equals", text: "SECRET_AX_BODY_TEXT", present: true }],
          timeout_ms: 0,
        },
      });
      assert.equal(rejRes.isError, true);
      assert.equal(rejRes.code, "INVALID_ARGS");
    }

    const restartedRes = await client.request("state/verify", {
      arguments: {
        app: "RestartedAlias",
        expected_target: target,
        predicates: [{ kind: "text", match: "equals", text: "SECRET_AX_BODY_TEXT", present: true }],
        timeout_ms: 0,
      },
    });
    assert.equal(restartedRes.isError, false);
    const restartedJson = JSON.parse(restartedRes.content[0].text);
    assert.equal(restartedJson.status, "unknown");
    assert.equal(restartedJson.samples, 0);
    assert.equal(restartedJson.target, undefined);
    assert.equal(restartedJson.checks[0].reason, "process_changed");

    for (const unprovableApp of ["UnknownApp", "ConflictCacheAlias"]) {
      const unprovRes = await client.request("state/verify", {
        arguments: {
          app: unprovableApp,
          expected_target: target,
          predicates: [{ kind: "text", match: "equals", text: "SECRET_AX_BODY_TEXT", present: true }],
          timeout_ms: 0,
        },
      });
      assert.equal(unprovRes.isError, false);
      const unprovJson = JSON.parse(unprovRes.content[0].text);
      assert.equal(unprovJson.status, "unknown");
      assert.equal(unprovJson.samples, 0);
      assert.equal(unprovJson.target, undefined);
      assert.equal(unprovJson.checks[0].reason, "observation_unavailable");
    }
    assert.equal(observeCalls, observeBeforeRejects, "Rejected/unprovable ownership must perform 0 AX observations");
    assert.equal(peerCalls.length, 0);
    assert.equal(wakeCalls, 0);
    assert.equal(broker.state.headlessStats.snapshotsIssued, shotsIssuedBeforeB1);

    // 5. B4: Deterministic queue order proves polling gap yields serial queue without wall-clock threshold
    observeMode = "slow_multi_sample";
    observeCalls = 0;
    seqEvents.length = 0;
    seqListPromise = null;
    const peerCallsBeforeStep5 = peerCalls.length;
    const slowVerifyP = client
      .request("state/verify", {
        arguments: {
          app: target.bundleId,
          predicates: [{ kind: "text", match: "equals", text: "Missing", present: false }],
          timeout_ms: 900,
          stable_samples: 3,
        },
      })
      .then((res) => {
        seqEvents.push("verify-done");
        return res;
      });
    const slowVerifyRes = await slowVerifyP;
    assert.ok(seqListPromise, "sample-1 must have initiated concurrent list_apps");
    const listDuringVerify = await seqListPromise;
    assert.equal(slowVerifyRes.isError, false);
    const slowVerifyJson = JSON.parse(slowVerifyRes.content[0].text);
    assert.equal(slowVerifyJson.status, "satisfied");
    assert.equal(slowVerifyJson.samples, 3);
    assert.equal(listDuringVerify.isError, false);
    assert.equal(peerCalls.slice(peerCallsBeforeStep5).filter((c) => c.name === "list_apps").length, 1);
    assert.deepEqual(seqEvents, [
      "sample-1-start",
      "sample-1-end",
      "list-apps",
      "sample-2-start",
      "verify-done",
    ]);

    // 6. Paused state allows read-only verify_state; in-flight pause & B5 parent+child signal merging
    observeMode = "normal";
    broker.takeoverController.requestPause({ reason: "ui_button", detail: "p11-paused-read" });
    const pausedVerify = await client.request("state/verify", {
      arguments: {
        expected_target: target,
        predicates: [{ kind: "text", match: "equals", text: "SECRET_AX_BODY_TEXT", present: true }],
        timeout_ms: 0,
      },
    });
    assert.equal(pausedVerify.isError, false);
    assert.equal(JSON.parse(pausedVerify.content[0].text).status, "satisfied");
    await broker.takeoverController.resume({ expectedPauseEpoch: broker.takeoverController.pauseEpoch });

    const abortVerifyP = broker.executeVerifyState({
      app: target.bundleId,
      predicates: [{ kind: "text", match: "equals", text: "Missing", present: false }],
      timeout_ms: 2000,
      stable_samples: 5,
    });
    setTimeout(() => {
      broker.takeoverController.requestPause({ reason: "ui_button", detail: "p11-mid-verify" });
    }, 30);
    const abortedVerify = await abortVerifyP;
    assert.equal(abortedVerify.isError, true);
    assert.equal(abortedVerify.code, "PAUSED");
    assert.equal(abortedVerify.structuredContent, undefined);
    assert.equal(abortedVerify.deliveryState, undefined);
    await broker.takeoverController.resume({ expectedPauseEpoch: broker.takeoverController.pauseEpoch });

    // B5: parentOperation + independent options.signal merging (and Node 18 fallback cleanup)
    const origAbortAny = AbortSignal.any;
    for (const useFallbackMerge of [false, true]) {
      if (useFallbackMerge) AbortSignal.any = undefined;
      try {
        const parentOp = broker.takeoverController.admit({
          name: "parent-repl",
          isAi: true,
          isMutating: false,
          allowReadWhenPaused: true,
        });
        const baseParentListeners = getEventListeners(parentOp.signal, "abort").length;

        const okChildCtrl = new AbortController();
        const okParentRes = await broker.executeVerifyState(
          {
            expected_target: target,
            predicates: [{ kind: "text", match: "equals", text: "SECRET_AX_BODY_TEXT", present: true }],
            timeout_ms: 0,
          },
          { parentOperation: parentOp, signal: okChildCtrl.signal }
        );
        assert.equal(okParentRes.isError, false);
        assert.equal(parentOp.disposed, false);
        assert.equal(getEventListeners(parentOp.signal, "abort").length, baseParentListeners);
        assert.equal(getEventListeners(okChildCtrl.signal, "abort").length, 0);

        const cancelChildCtrl = new AbortController();
        setTimeout(() => cancelChildCtrl.abort(new Error("child_cancel_only")), 25);
        const childAbortedRes = await broker.executeVerifyState(
          {
            app: target.bundleId,
            predicates: [{ kind: "text", match: "equals", text: "Missing", present: false }],
            timeout_ms: 1500,
            stable_samples: 5,
          },
          { parentOperation: parentOp, signal: cancelChildCtrl.signal }
        );
        assert.equal(childAbortedRes.isError, true);
        assert.equal(childAbortedRes.code, "CANCELLED");
        assert.equal(childAbortedRes.structuredContent, undefined);
        assert.equal(parentOp.disposed, false);
        assert.equal(parentOp.signal.aborted, false);
        assert.equal(getEventListeners(parentOp.signal, "abort").length, baseParentListeners);
        assert.equal(getEventListeners(cancelChildCtrl.signal, "abort").length, 0);

        // Parent PAUSED wins over child CANCELLED with matching PAUSED message
        const bothCancelCtrl = new AbortController();
        bothCancelCtrl.abort(new Error("child cancel"));
        const pausedParentOp = broker.takeoverController.admit({
          name: "parent-paused",
          isAi: true,
          isMutating: false,
          allowReadWhenPaused: true,
        });
        const pauseErr = new Error("paused by user");
        pauseErr.code = "PAUSED";
        pausedParentOp.controller.abort(pauseErr);
        const pausedPriorityRes = await broker.executeVerifyState(
          {
            expected_target: target,
            predicates: [{ kind: "text", match: "equals", text: "SECRET_AX_BODY_TEXT", present: true }],
            timeout_ms: 0,
          },
          { parentOperation: pausedParentOp, signal: bothCancelCtrl.signal }
        );
        assert.equal(pausedPriorityRes.isError, true);
        assert.equal(pausedPriorityRes.code, "PAUSED");
        assert.match(pausedPriorityRes.content[0].text, /paused by user/);
        assert.equal(getEventListeners(pausedParentOp.signal, "abort").length, 0);
        assert.equal(getEventListeners(bothCancelCtrl.signal, "abort").length, 0);

        broker.takeoverController.clearOperation(parentOp);
        broker.takeoverController.clearOperation(pausedParentOp);
      } finally {
        AbortSignal.any = origAbortAny;
      }
    }

    // 7. Reconnectable transient socket drop during tools/call(verify_state) normalizes and replays as state/verify (B6)
    let dropOnce = true;
    const reconnMethods = [];
    const reconnectingSock = path.join(tmpdir(), `cua-p11-reconn-${process.pid}-${Date.now()}.sock`);
    const connServer = net.createServer((c) => {
      let b = "";
      c.setEncoding("utf8");
      c.on("data", (ch) => {
        b += ch;
        let idx;
        while ((idx = b.indexOf("\n")) >= 0) {
          const line = b.slice(0, idx).trim();
          b = b.slice(idx + 1);
          if (!line) continue;
          const m = JSON.parse(line);
          reconnMethods.push(m.method);
          if (m.method === "state/verify" && dropOnce) {
            dropOnce = false;
            c.destroy();
            return;
          }
          c.write(
            `${JSON.stringify({
              jsonrpc: "2.0",
              id: m.id,
              result: { isError: false, content: [{ type: "text", text: JSON.stringify({ status: "satisfied", samples: 1, checks: [{ index: 0, status: "satisfied" }] }) }] },
            })}\n`
          );
        }
      });
    });
    await new Promise((r) => connServer.listen(reconnectingSock, r));
    const reconnClient = new BrokerRpcClient({ socketPath: reconnectingSock, autoSpawn: false, enableFallback: false });
    try {
      const reconnOut = await reconnClient.request("tools/call", {
        name: "verify_state",
        arguments: { expected_target: target, predicates: [{ kind: "text", match: "equals", text: "X", present: true }], timeout_ms: 0 },
      });
      assert.equal(reconnOut.isError, false);
      assert.equal(JSON.parse(reconnOut.content[0].text).status, "satisfied");
      assert.deepEqual(reconnMethods, ["state/verify", "state/verify"]);
    } finally {
      await reconnClient.close();
      await new Promise((r) => connServer.close(r));
      rmSync(reconnectingSock, { force: true });
    }

    // 8. Legacy UDS broker rejecting state/verify (-32601) never falls back to tools/call (B7)
    const legacyMethods = [];
    const legacyServer = net.createServer((c) => {
      let b = "";
      c.setEncoding("utf8");
      c.on("data", (ch) => {
        b += ch;
        let idx;
        while ((idx = b.indexOf("\n")) >= 0) {
          const line = b.slice(0, idx).trim();
          b = b.slice(idx + 1);
          if (!line) continue;
          const m = JSON.parse(line);
          legacyMethods.push(m.method);
          if (m.method === "tools/list") {
            c.write(`${JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { tools: [] } })}\n`);
          } else {
            c.write(
              `${JSON.stringify({
                jsonrpc: "2.0",
                id: m.id,
                error: {
                  code: -32601,
                  message: `Unknown broker method: ${m.method} (not socket closed)`,
                },
              })}\n`
            );
          }
        }
      });
    });
    await new Promise((r) => legacyServer.listen(legacySock, r));
    const mcpChild = spawn(process.execPath, [path.join(PROJECT_ROOT, "src/mcp-server.mjs")], {
      env: { ...process.env, AGY_CUA_BROKER_SOCK: legacySock },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let mcpBuf = "";
    const mcpWaiters = new Map();
    mcpChild.stdout.setEncoding("utf8");
    mcpChild.stdout.on("data", (chunk) => {
      mcpBuf += chunk;
      let nl;
      while ((nl = mcpBuf.indexOf("\n")) >= 0) {
        const l = mcpBuf.slice(0, nl).trim();
        mcpBuf = mcpBuf.slice(nl + 1);
        if (!l) continue;
        const msg = JSON.parse(l);
        mcpWaiters.get(String(msg.id))?.(msg);
      }
    });
    const callMcp = (id, method, params = {}) =>
      new Promise((resolve) => {
        mcpWaiters.set(String(id), resolve);
        mcpChild.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      });
    const directFallbackClient = new BrokerRpcClient({
      socketPath: legacySock,
      autoSpawn: false,
      enableFallback: true,
    });
    try {
      await callMcp(1, "initialize", { protocolVersion: "2025-06-18" });
      const legacyCall = await callMcp(2, "tools/call", {
        name: "verify_state",
        arguments: { app: "com.nonexistent.NeverLaunch", predicates: [{ kind: "text", match: "equals", text: "OK", present: true }] },
      });
      assert.equal(legacyCall.result?.isError, true);
      assert.equal(legacyCall.result?.code, "LEGACY_BROKER");

      await assert.rejects(
        () =>
          directFallbackClient.request("tools/call", {
            name: "verify_state",
            arguments: { app: "com.nonexistent.NeverLaunch", predicates: [{ kind: "text", match: "equals", text: "OK", present: true }] },
          }),
        (err) => err?.rpcCode === -32601
      );
      await assert.rejects(
        () =>
          directFallbackClient.request("state/verify", {
            previewScope: "bad scope!",
            arguments: { app: target.bundleId, predicates: [{ kind: "text", match: "equals", text: "OK", present: true }] },
          }),
        (err) => err?.rpcCode === -32602
      );
      assert.equal(legacyMethods.includes("tools/call"), false, "Must NEVER fall back to tools/call on legacy broker");
    } finally {
      await directFallbackClient.close();
      mcpChild.kill("SIGTERM");
      await new Promise((r) => legacyServer.close(r));
      rmSync(legacySock, { force: true });
    }

    // 9. B8: sampleWindowObservation invalid PID/WID branches return all-null target without calling observeWindow
    const obsCountBeforeB8 = observeCalls;
    const badWidSample = await broker.sampleWindowObservation({
      app: target.bundleId,
      windowId: 1.5,
    });
    assert.equal(badWidSample.sourceTrusted, false);
    assert.deepEqual(badWidSample.incompleteReasons, ["window_mismatch"]);
    assert.deepEqual(badWidSample.target, {
      bundleId: null,
      pid: null,
      processToken: null,
      windowId: null,
    });

    const missingProcSample = await broker.sampleWindowObservation({
      app: "UnknownApp",
      windowId: 505,
    });
    assert.equal(missingProcSample.sourceTrusted, false);
    assert.deepEqual(missingProcSample.incompleteReasons, ["process_changed"]);
    assert.deepEqual(missingProcSample.target, {
      bundleId: null,
      pid: null,
      processToken: null,
      windowId: null,
    });
    assert.equal(observeCalls, obsCountBeforeB8);
  } finally {
    await client.close();
    await broker.close();
    rmSync(sock, { force: true });
  }
});

test("P1-1 B2: app-only verify rejects wrong AX bundle, never mixes cached/live identity, supports coherent cache-only, fails closed on stopped/ambiguous, and runs lookup once", async () => {
  const sock = path.join(tmpdir(), `cua-p11-b2-${process.pid}-${Date.now()}.sock`);
  let observeCalls = 0;
  let lastObserveOpts = null;
  let lookupCalls = 0;
  let liveMode = "normal";
  let observeBundleMode = "wrong_bundle";
  const target = {
    bundleId: "com.example.VerifyApp",
    pid: process.pid,
    processToken: `${process.pid}:b2`,
    windowId: 505,
  };
  const peer = {
    async listTools() {
      return { tools: [{ name: "list_apps" }, { name: "get_app_state" }] };
    },
    async callTool() {
      throw new Error("NativePeer must not be called by verify_state");
    },
    close() {},
  };
  const broker = new ComputerUseBrokerServer({
    webPort: 0,
    uiToken: "p11-b2-tok",
    socketPath: sock,
    infoPath: null,
    actionPeer: peer,
    streamPeer: peer,
    launchHelperOnStart: false,
    runningAppIdentityFn: async (appQuery) => {
      lookupCalls += 1;
      if (liveMode === "stopped") {
        return { alive: false, pid: target.pid, bundleId: target.bundleId, processToken: target.processToken };
      }
      if (liveMode === "ambiguous") {
        return { alive: false, ambiguous: true, pid: null, bundleId: null, processToken: null };
      }
      if (liveMode === "partial_live") {
        return { alive: true, pid: target.pid, bundleId: target.bundleId };
      }
      if (liveMode === "new_gen") {
        return {
          alive: true,
          pid: target.pid + 1,
          bundleId: target.bundleId,
          processToken: `${target.pid + 1}:newgen`,
        };
      }
      if (liveMode === "live_mismatch_bundle") {
        return {
          alive: true,
          pid: target.pid + 2,
          bundleId: "com.example.OtherApp",
          processToken: `${target.pid + 2}:other`,
        };
      }
      if (appQuery === target.bundleId || appQuery === "VerifyApp" || appQuery === "VerifyApp.app") {
        return {
          alive: true,
          pid: target.pid,
          bundleId: target.bundleId,
          processToken: target.processToken,
        };
      }
      return null;
    },
    axBridge: {
      enabled: true,
      async checkPermissions() {
        return { accessibility: true, screenRecording: true };
      },
      async getFocusedWindowInfo() {
        return { wid: 505, title: "Live Title", windowIds: [505] };
      },
      async observeWindow(opts) {
        observeCalls += 1;
        lastObserveOpts = opts;
        const obsBundle =
          observeBundleMode === "wrong_bundle" ? "com.example.WrongApp" : target.bundleId;
        const obsPid = liveMode === "new_gen" ? target.pid + 1 : target.pid;
        const obsTok =
          liveMode === "new_gen" ? `${target.pid + 1}:newgen` : target.processToken;
        return {
          target: { bundleId: obsBundle, pid: obsPid, processToken: obsTok, windowId: opts?.wid || 505 },
          title: "Live Title",
          source: "native_ax",
          sourceTrusted: true,
          walk_complete: true,
          elements_complete: true,
          observations_truncated: false,
          observations: [{ kind: "text", role: "AXStaticText", text: "Ready" }],
          elements: [],
          incompleteReasons: [],
        };
      },
      async close() {},
    },
  });
  await broker.start();
  const client = new BrokerRpcClient({ socketPath: sock, autoSpawn: false, enableFallback: false });
  try {
    // 1. P1-1 app-only verify rejects wrong AX bundle for canonical ID, short name, and .app
    for (const appName of [target.bundleId, "VerifyApp", "VerifyApp.app"]) {
      const res = await client.request("state/verify", {
        arguments: {
          app: appName,
          predicates: [{ kind: "text", match: "equals", text: "Ready", present: true }],
          timeout_ms: 0,
        },
      });
      assert.equal(res.isError, false);
      const body = JSON.parse(res.content[0].text);
      assert.equal(body.status, "unknown");
      assert.equal(body.target, undefined);
      assert.equal(body.checks[0].reason, "window_mismatch");
    }

    // 2. P1-1 verify never mixes cached and live process identity
    observeBundleMode = "match";
    // (a) Partial cache (missing processToken) + full live identity (same pid/bundle) -> adopts full live identity, never reuses unverified cached WID
    broker.registry.recordMeta("PartialCacheApp", {
      bundleId: target.bundleId,
      pid: target.pid,
      windowId: 777,
      windowTitle: "Stale Cache Title",
    });
    // Verify using VerifyApp (whose cache we seed without processToken)
    broker.registry.recordMeta("VerifyApp", {
      bundleId: target.bundleId,
      pid: target.pid,
      windowId: 777,
      windowTitle: "Stale Cache Title",
    });
    const partialCacheRes = await client.request("state/verify", {
      arguments: {
        app: "VerifyApp",
        predicates: [{ kind: "text", match: "equals", text: "Ready", present: true }],
        timeout_ms: 0,
      },
    });
    assert.equal(JSON.parse(partialCacheRes.content[0].text).status, "satisfied");
    assert.equal(lastObserveOpts.pid, target.pid);
    assert.equal(lastObserveOpts.processToken, target.processToken);
    assert.equal(lastObserveOpts.bundleId, target.bundleId);
    assert.equal(lastObserveOpts.wid, 505, "Unproven cache without processToken must not reuse cached WID 777");

    // (b) Cache PID/token conflicts with live new generation -> unknown(process_changed), 0 samples
    broker.registry.recordMeta(
      "VerifyApp",
      { bundleId: target.bundleId, pid: target.pid, windowId: 777, windowTitle: "Old" },
      { processToken: target.processToken }
    );
    liveMode = "new_gen";
    const obsBeforeConflict = observeCalls;
    const conflictPidRes = await client.request("state/verify", {
      arguments: {
        app: "VerifyApp",
        predicates: [{ kind: "text", match: "equals", text: "Ready", present: true }],
        timeout_ms: 0,
      },
    });
    const conflictPidBody = JSON.parse(conflictPidRes.content[0].text);
    assert.equal(conflictPidBody.status, "unknown");
    assert.equal(conflictPidBody.samples, 0);
    assert.equal(conflictPidBody.checks[0].reason, "process_changed");
    assert.equal(observeCalls, obsBeforeConflict);

    // Cross-key check: VerifyApp.app also detects process_changed via resolved live bundle cache
    const conflictDotAppRes = await client.request("state/verify", {
      arguments: {
        app: "VerifyApp.app",
        predicates: [{ kind: "text", match: "equals", text: "Ready", present: true }],
        timeout_ms: 0,
      },
    });
    const conflictDotAppBody = JSON.parse(conflictDotAppRes.content[0].text);
    assert.equal(conflictDotAppBody.status, "unknown");
    assert.equal(conflictDotAppBody.samples, 0);
    assert.equal(conflictDotAppBody.checks[0].reason, "process_changed");
    assert.equal(observeCalls, obsBeforeConflict);

    // (c) Name cache bundle conflicts with live bundle -> unknown(observation_unavailable), 0 samples
    liveMode = "live_mismatch_bundle";
    const bundleConflictRes = await client.request("state/verify", {
      arguments: {
        app: "VerifyApp",
        predicates: [{ kind: "text", match: "equals", text: "Ready", present: true }],
        timeout_ms: 0,
      },
    });
    const bundleConflictBody = JSON.parse(bundleConflictRes.content[0].text);
    assert.equal(bundleConflictBody.status, "unknown");
    assert.equal(bundleConflictBody.samples, 0);
    assert.equal(bundleConflictBody.checks[0].reason, "observation_unavailable");
    assert.equal(observeCalls, obsBeforeConflict);

    // (d) Canonical bundle ID conflicts with live bundle -> unknown(window_mismatch), 0 samples
    const canonicalConflict = await client.request("state/verify", {
      arguments: {
        app: "com.example.CanonicalWant",
        predicates: [{ kind: "text", match: "equals", text: "Ready", present: true }],
        timeout_ms: 0,
      },
    });
    const canonicalConflictBody = JSON.parse(canonicalConflict.content[0].text);
    assert.equal(canonicalConflictBody.status, "unknown");
    assert.equal(canonicalConflictBody.samples, 0);
    assert.equal(canonicalConflictBody.checks[0].reason, "window_mismatch");
    assert.equal(observeCalls, obsBeforeConflict);

    // 3. P1-1 stopped, ambiguous, missing-when-live-capable, and partial-live apps fail closed without observation
    for (const mode of ["stopped", "ambiguous", "partial_live", "missing"]) {
      liveMode = mode;
      const stoppedRes = await client.request("state/verify", {
        arguments: {
          app: mode === "missing" ? "UnknownStoppedApp" : "VerifyApp",
          predicates: [{ kind: "text", match: "equals", text: "Ready", present: true }],
          timeout_ms: 0,
        },
      });
      const stoppedBody = JSON.parse(stoppedRes.content[0].text);
      assert.equal(stoppedBody.status, "unknown");
      assert.equal(stoppedBody.samples, 0);
      assert.equal(stoppedBody.target, undefined);
      assert.equal(stoppedBody.checks[0].reason, "observation_unavailable");
      assert.equal(observeCalls, obsBeforeConflict);
    }

    // Also test coherent cache present, app exited (live returns null) -> must NOT fall back to stale cache
    broker.registry.recordMeta(
      "StoppedCachedApp",
      { bundleId: "com.example.Stopped", pid: 9991, windowId: 111 },
      { processToken: "9991:1" }
    );
    const exitedCached = await client.request("state/verify", {
      arguments: {
        app: "StoppedCachedApp",
        predicates: [{ kind: "text", match: "equals", text: "Ready", present: true }],
        timeout_ms: 0,
      },
    });
    assert.equal(JSON.parse(exitedCached.content[0].text).samples, 0);
    assert.equal(observeCalls, obsBeforeConflict);

    // 4. P1-1 verify identity lookup runs once per verification across multi-sample polling
    liveMode = "normal";
    lookupCalls = 0;
    const multiRes = await client.request("state/verify", {
      arguments: {
        app: target.bundleId,
        predicates: [{ kind: "text", match: "equals", text: "NeverSeen", present: false }],
        timeout_ms: 500,
        stable_samples: 3,
      },
    });
    const multiBody = JSON.parse(multiRes.content[0].text);
    assert.equal(multiBody.status, "satisfied");
    assert.equal(multiBody.samples, 3);
    assert.equal(lookupCalls, 1);
  } finally {
    await client.close();
    await broker.close();
    rmSync(sock, { force: true });
  }

  // 5. P1-1 cache-only verification preserves coherent identity (default resolveRunningAppIdentity + mock bridge without findRunningApp)
  const cacheSock = path.join(tmpdir(), `cua-p11-cacheonly-${process.pid}-${Date.now()}.sock`);
  let cacheObsMode = "match";
  const cacheTarget = {
    bundleId: "com.example.CacheOnly",
    pid: process.pid,
    processToken: `${process.pid}:co1`,
    windowId: 808,
  };
  const cacheBroker = new ComputerUseBrokerServer({
    webPort: 0,
    socketPath: cacheSock,
    infoPath: null,
    launchHelperOnStart: false,
    actionPeer: peer,
    streamPeer: peer,
    axBridge: {
      enabled: true,
      async checkPermissions() {
        return { accessibility: true, screenRecording: true };
      },
      async observeWindow(opts) {
        return {
          target: {
            bundleId: cacheObsMode === "wrong" ? "com.example.Wrong" : cacheTarget.bundleId,
            pid: opts?.pid || cacheTarget.pid,
            processToken: cacheTarget.processToken,
            windowId: opts?.wid || cacheTarget.windowId,
          },
          title: "CacheDoc",
          source: "native_ax",
          sourceTrusted: true,
          walk_complete: true,
          elements_complete: true,
          observations_truncated: false,
          observations: [{ kind: "text", role: "AXStaticText", text: "Ready" }],
          elements: [],
          incompleteReasons: [],
        };
      },
      async close() {},
    },
  });
  await cacheBroker.start();
  try {
    cacheBroker.registry.recordMeta(
      "CacheAlias",
      { bundleId: cacheTarget.bundleId, pid: cacheTarget.pid, windowId: cacheTarget.windowId },
      { processToken: cacheTarget.processToken }
    );
    const okCache = await cacheBroker.executeVerifyState({
      app: "CacheAlias",
      predicates: [{ kind: "text", match: "equals", text: "Ready", present: true }],
      timeout_ms: 0,
    });
    assert.equal(okCache.isError, false);
    assert.equal(JSON.parse(okCache.content[0].text).status, "satisfied");

    cacheObsMode = "wrong";
    const badAxCache = await cacheBroker.executeVerifyState({
      app: "CacheAlias",
      predicates: [{ kind: "text", match: "equals", text: "Ready", present: true }],
      timeout_ms: 0,
    });
    assert.equal(badAxCache.isError, false);
    assert.equal(JSON.parse(badAxCache.content[0].text).status, "unknown");
    assert.equal(JSON.parse(badAxCache.content[0].text).target, undefined);

    // Partial cache (no processToken) with no live capability fails closed
    cacheBroker.registry.recordMeta("PartialOnly", {
      bundleId: "com.example.PartialOnly",
      pid: process.pid,
      windowId: 809,
    });
    const partialFail = await cacheBroker.executeVerifyState({
      app: "PartialOnly",
      predicates: [{ kind: "text", match: "equals", text: "Ready", present: true }],
      timeout_ms: 0,
    });
    assert.equal(partialFail.isError, false);
    assert.equal(JSON.parse(partialFail.content[0].text).samples, 0);
    assert.equal(JSON.parse(partialFail.content[0].text).checks[0].reason, "observation_unavailable");
  } finally {
    await cacheBroker.close();
    rmSync(cacheSock, { force: true });
  }
});

test("P1-1 B3: broker and UDS state/verify sanitize internal exceptions and MCP maps broker failures to INTERNAL_ERROR", async () => {
  const sock = path.join(tmpdir(), `cua-p11-b3-${process.pid}-${Date.now()}.sock`);
  const target = {
    bundleId: "com.example.ErrApp",
    pid: process.pid,
    processToken: `${process.pid}:err1`,
    windowId: 901,
  };
  const peer = {
    async listTools() {
      return { tools: [{ name: "list_apps" }] };
    },
    async callTool() {
      throw new Error("NativePeer must never be called");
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
    axBridge: {
      enabled: true,
      async checkPermissions() {
        return { accessibility: true, screenRecording: true };
      },
      async close() {},
    },
  });
  await broker.start();
  const client = new BrokerRpcClient({ socketPath: sock, autoSpawn: false, enableFallback: false });
  try {
    // 1. P1-1 broker verification errors are sanitized tool results (direct & UDS)
    const origSample = broker.sampleWindowObservation;
    try {
      broker.sampleWindowObservation = async () => {
        throw new Error("SECRET_INTERNAL_MARKER");
      };
      const before = broker.actionMetrics.snapshot();
      const directErr = await broker.executeVerifyState({
        expected_target: target,
        predicates: [{ kind: "text", match: "equals", text: "Done", present: true }],
        timeout_ms: 0,
      });
      const udsErr = await client.request("state/verify", {
        arguments: {
          expected_target: target,
          predicates: [{ kind: "text", match: "equals", text: "Done", present: true }],
          timeout_ms: 0,
        },
      });
      for (const res of [directErr, udsErr]) {
        assert.equal(res.isError, true);
        assert.equal(res.code, "INTERNAL_ERROR");
        assert.equal(res.structuredContent, undefined);
        assert.equal(res.deliveryState, undefined);
        assert.equal(res.safeToRetry, undefined);
        assert.equal(res.fatal, undefined);
        assert.doesNotMatch(
          JSON.stringify(res),
          /SECRET_INTERNAL_MARKER|sent_unknown|WRITE_OUTCOME_UNKNOWN/
        );
      }
      const after = broker.actionMetrics.snapshot();
      assert.equal(after.verifyOutcomeCounts.error, before.verifyOutcomeCounts.error + 2);
      assert.equal(after.verifyBySource.verify_state.calls, before.verifyBySource.verify_state.calls + 2);
    } finally {
      broker.sampleWindowObservation = origSample;
    }

    // 2. P1-1 state/verify route contains escaped internal exceptions and keeps -32602 for invalid scope
    const origExec = broker.executeVerifyState;
    try {
      broker.executeVerifyState = async () => {
        throw new Error("ESCAPED_SECRET_MARKER");
      };
      const escapedRes = await client.request("state/verify", {
        arguments: {
          expected_target: target,
          predicates: [{ kind: "text", match: "equals", text: "Done", present: true }],
          timeout_ms: 0,
        },
      });
      assert.equal(escapedRes.isError, true);
      assert.equal(escapedRes.code, "INTERNAL_ERROR");
      assert.equal(JSON.stringify(escapedRes).includes("ESCAPED_SECRET_MARKER"), false);
      await assert.rejects(
        () =>
          client.request("state/verify", {
            previewScope: "bad scope!",
            arguments: {
              expected_target: target,
              predicates: [{ kind: "text", match: "equals", text: "Done", present: true }],
            },
          }),
        (err) => err?.rpcCode === -32602
      );
    } finally {
      broker.executeVerifyState = origExec;
    }
  } finally {
    await client.close();
    await broker.close();
    rmSync(sock, { force: true });
  }

  // 3. P1-1 MCP verify_state maps broker failures to INTERNAL_ERROR over real stdio MCP
  const mockSock = path.join(tmpdir(), `cua-p11-mcp-b3-${process.pid}-${Date.now()}.sock`);
  let mockMode = "rpc_32000";
  const mockMethods = [];
  let dropRemaining = 0;
  const mockServer = net.createServer((c) => {
    let buf = "";
    c.setEncoding("utf8");
    c.on("data", (ch) => {
      buf += ch;
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        mockMethods.push(msg.method);
        if (msg.method === "tools/list") {
          c.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [] } })}\n`);
          continue;
        }
        if (msg.method === "state/verify") {
          if (dropRemaining > 0) {
            dropRemaining -= 1;
            c.destroy();
            return;
          }
          if (mockMode === "rpc_32000") {
            c.write(
              `${JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                error: { code: -32000, message: "state/verify SECRET_BROKER_MARKER" },
              })}\n`
            );
            continue;
          }
          if (mockMode === "rpc_32601") {
            c.write(
              `${JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                error: { code: -32601, message: "Unknown broker method: state/verify" },
              })}\n`
            );
            continue;
          }
          if (mockMode === "tool_invalid_args") {
            c.write(
              `${JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: { isError: true, code: "INVALID_ARGS", content: [{ type: "text", text: "[INVALID_ARGS] bad" }] },
              })}\n`
            );
            continue;
          }
          if (mockMode === "tool_paused" || mockMode === "tool_cancelled") {
            const code = mockMode === "tool_paused" ? "PAUSED" : "CANCELLED";
            c.write(
              `${JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: { isError: true, code, content: [{ type: "text", text: `[${code}] stopped` }] },
              })}\n`
            );
            continue;
          }
          c.write(
            `${JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                isError: false,
                content: [{ type: "text", text: JSON.stringify({ status: "satisfied", samples: 1, checks: [{ index: 0, status: "satisfied" }] }) }],
              },
            })}\n`
          );
        }
      }
    });
  });
  await new Promise((r) => mockServer.listen(mockSock, r));
  const mcpChild = spawn(process.execPath, [path.join(PROJECT_ROOT, "src/mcp-server.mjs")], {
    env: { ...process.env, AGY_CUA_BROKER_SOCK: mockSock },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let mcpBuf = "";
  const mcpWaiters = new Map();
  mcpChild.stdout.setEncoding("utf8");
  mcpChild.stdout.on("data", (chunk) => {
    mcpBuf += chunk;
    let idx;
    while ((idx = mcpBuf.indexOf("\n")) >= 0) {
      const l = mcpBuf.slice(0, idx).trim();
      mcpBuf = mcpBuf.slice(idx + 1);
      if (!l) continue;
      const m = JSON.parse(l);
      mcpWaiters.get(String(m.id))?.(m);
    }
  });
  const callMcp = (id, method, params = {}) =>
    new Promise((resolve) => {
      mcpWaiters.set(String(id), resolve);
      mcpChild.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  try {
    await callMcp(1, "initialize", { protocolVersion: "2025-06-18" });
    const reqArgs = {
      expected_target: target,
      predicates: [{ kind: "text", match: "equals", text: "Done", present: true }],
      timeout_ms: 0,
    };

    // -32000 with secret marker -> INTERNAL_ERROR tool result (no JSON-RPC error, no secret leak)
    mockMode = "rpc_32000";
    const r32000 = await callMcp(2, "tools/call", { name: "verify_state", arguments: reqArgs });
    assert.equal(r32000.error, undefined);
    assert.equal(r32000.result?.isError, true);
    assert.equal(r32000.result?.code, "INTERNAL_ERROR");
    assert.doesNotMatch(JSON.stringify(r32000), /SECRET_BROKER_MARKER|sent_unknown|WRITE_OUTCOME_UNKNOWN/);
    assert.equal(r32000.result?.structuredContent, undefined);

    // Two consecutive drops -> reconnect exhausted -> INTERNAL_ERROR
    mockMode = "ok";
    dropRemaining = 2;
    const rDrop2 = await callMcp(3, "tools/call", { name: "verify_state", arguments: reqArgs });
    assert.equal(rDrop2.error, undefined);
    assert.equal(rDrop2.result?.isError, true);
    assert.equal(rDrop2.result?.code, "INTERNAL_ERROR");

    // First drop, second succeeds -> normal satisfied
    mockMode = "ok";
    dropRemaining = 1;
    const rDrop1 = await callMcp(4, "tools/call", { name: "verify_state", arguments: reqArgs });
    assert.equal(rDrop1.error, undefined);
    assert.equal(rDrop1.result?.isError, false);
    assert.equal(JSON.parse(rDrop1.result.content[0].text).status, "satisfied");

    // -32601 -> LEGACY_BROKER
    mockMode = "rpc_32601";
    const rLegacy = await callMcp(5, "tools/call", { name: "verify_state", arguments: reqArgs });
    assert.equal(rLegacy.result?.isError, true);
    assert.equal(rLegacy.result?.code, "LEGACY_BROKER");

    // Preserve INVALID_ARGS, PAUSED, CANCELLED
    for (const [idxId, mode, expectedCode] of [
      [6, "tool_invalid_args", "INVALID_ARGS"],
      [7, "tool_paused", "PAUSED"],
      [8, "tool_cancelled", "CANCELLED"],
    ]) {
      mockMode = mode;
      const rMode = await callMcp(idxId, "tools/call", { name: "verify_state", arguments: reqArgs });
      assert.equal(rMode.result?.isError, true);
      assert.equal(rMode.result?.code, expectedCode);
    }

    assert.equal(mockMethods.includes("tools/call"), false);
  } finally {
    mcpChild.kill("SIGTERM");
    await new Promise((r) => mockServer.close(r));
    rmSync(mockSock, { force: true });
  }
});

test("P1-3: sidecar/info caches runtimeIdentity once, omits it from /api/state & /api/permissions, and handles missing files gracefully", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "cua-p13-broker-"));
  const rtDir = path.join(dir, "runtime");
  const missingRtDir = path.join(dir, "missing-runtime");
  mkdirSync(path.join(rtDir, "src", "ui"), { recursive: true });
  mkdirSync(missingRtDir, { recursive: true });
  writeFileSync(path.join(rtDir, "package.json"), JSON.stringify({ name: "rt", version: "1.1.6" }));
  for (const rel of RUNTIME_FINGERPRINT_FILES) {
    writeFileSync(path.join(rtDir, rel), `// ${rel} initial\n`);
  }

  const token = "broker-p13-secret-token";
  const sock1 = path.join(dir, "b1.sock");
  const sock2 = path.join(dir, "b2.sock");
  const fakeHelper = {
    appPath: path.join(rtDir, "native-runtime", "CUADesktopHelper.app"),
    available: true,
    getDiagnostics() {
      return {
        available: true,
        appPath: this.appPath,
        pid: 9876,
        capabilities: {},
      };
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
    async listTools() {
      return { tools: [] };
    },
    async callTool() {
      return { content: [{ type: "text", text: "[]" }] };
    },
    async close() {},
  };
  const fakeAx = {
    enabled: false,
    async checkPermissions() {
      return { platform: "darwin", accessibility: true, screenRecording: true };
    },
    async close() {},
  };

  const broker = new ComputerUseBrokerServer({
    webPort: 0,
    uiToken: token,
    socketPath: sock1,
    infoPath: null,
    runtimeDir: rtDir,
    actionPeer: fakePeer,
    streamPeer: fakePeer,
    axBridge: fakeAx,
    desktopHelperClient: fakeHelper,
    launchHelperOnStart: false,
  });
  const missingFpBroker = new ComputerUseBrokerServer({
    webPort: 0,
    uiToken: token,
    socketPath: sock2,
    infoPath: null,
    runtimeDir: missingRtDir,
    actionPeer: fakePeer,
    streamPeer: fakePeer,
    axBridge: fakeAx,
    desktopHelperClient: null,
    launchHelperOnStart: false,
  });

  const client1 = new BrokerRpcClient({ socketPath: sock1, autoSpawn: false, enableFallback: false });
  const client2 = new BrokerRpcClient({ socketPath: sock2, autoSpawn: false, enableFallback: false });

  try {
    const { webPort } = await broker.start();
    await missingFpBroker.start();

    const expectedFpAtStart = computeRuntimeFingerprint(rtDir);
    const infoBefore = await client1.request("sidecar/info", {});
    assert.equal(infoBefore.brokerPid, process.pid);
    assert.equal(infoBefore.packageVersion, "1.1.6");
    assert.equal(infoBefore.runtimeFingerprint, expectedFpAtStart);
    assert.equal(infoBefore.helperPath, fakeHelper.appPath);
    assert.equal(infoBefore.helperConnected, true);

    // Mutate a core file AFTER startup -> cached sidecar/info.runtimeFingerprint stays at startup value
    writeFileSync(path.join(rtDir, "src", "broker-sidecar.mjs"), "// modified after startup\n");
    const infoAfter = await client1.request("sidecar/info", {});
    assert.equal(infoAfter.runtimeFingerprint, expectedFpAtStart);
    assert.notEqual(infoAfter.runtimeFingerprint, computeRuntimeFingerprint(rtDir));

    // HTTP /api/state and /api/permissions must NEVER include runtimeDir or runtimeFingerprint
    const stateJson = await (
      await fetch(`http://127.0.0.1:${webPort}/api/state?token=${token}`)
    ).json();
    const permJson = await (
      await fetch(`http://127.0.0.1:${webPort}/api/permissions?token=${token}`)
    ).json();
    assert.equal(Object.hasOwn(stateJson, "runtimeDir"), false);
    assert.equal(Object.hasOwn(stateJson, "runtimeFingerprint"), false);
    assert.equal(Object.hasOwn(permJson, "runtimeDir"), false);
    assert.equal(Object.hasOwn(permJson, "runtimeFingerprint"), false);

    // Missing/unreadable core files yield runtimeFingerprint: null without blocking startup
    const missingInfo = await client2.request("sidecar/info", {});
    assert.equal(missingInfo.runtimeFingerprint, null);
    assert.equal(missingInfo.packageVersion, null);
    assert.equal(missingInfo.helperConnected, false);
  } finally {
    await client1.close();
    await client2.close();
    await broker.close();
    await missingFpBroker.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// In-memory only. Simulate two windows of one process, each visible on its
// own Space. The action peer has a single screenshot slot for the application.
function makeCoordinateFixture() {
  const app = "com.example.Canvas";
  const state = { wid: 101, token: `${process.pid}:2.000001`, writes: [] };
  const data = Buffer.from([
    0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x03, 0x23, 0x05, 0x00, 0x01, 0x01, 0x11, 0x00, 0xff, 0xd9,
  ]).toString("base64");
  const peer = {
    agentInstanceId: "fixture-1",
    async callTool(name, args, timeout, options) {
      if (name === "list_apps") return { content: [{ type: "text", text: `Canvas — ${app} [running]` }] };
      if (name === "get_app_state") return {
        isError: false,
        content: [
          { type: "text", text: `App=${app} (pid ${process.pid})\nWindow: "Canvas ${state.wid}", App: Canvas.` },
          { type: "image", mimeType: "image/jpeg", data },
        ],
      };
      state.beforeWrite?.();
      options?.beforeWriteCheck?.();
      state.writes.push([name, state.wid]);
      return { isError: false, content: [{ type: "text", text: "ok" }] };
    },
  };
  const broker = new ComputerUseBrokerServer({
    actionPeer: peer, streamPeer: { ...peer, agentInstanceId: "view-only" },
    socketPath: path.join(tmpdir(), "coordinate-unused.sock"), infoPath: null,
    desktopHelperClient: null, launchHelperOnStart: false,
    axBridge: {
      enabled: true,
      async checkPermissions() { return { accessibility: false, screenRecording: true }; },
      async getFocusedWindowInfo() {
        return {
          wid: state.wid, title: `Canvas ${state.wid}`, windowIds: [state.wid],
          windowBounds: { x: 0, y: 0, w: 1280, h: 803 },
        };
      },
    },
    processIdentityFn: async (pid) => ({ alive: true, pid, processToken: state.token }),
    runningAppIdentityFn: async () => ({ bundleId: app, pid: process.pid, processToken: state.token }),
    rendererAccessibilityFn: async () => ({ definitive: true, changed: false }),
    focusController: { getFrontmostApp: async () => null, sweepDelaysMs: [] },
    permissionsFn: async () => ({ accessibility: false, screenRecording: true }),
  });
  broker.actionExecutor.postActionDelayMs = 0;
  broker.state.permissions.accessibility = false;
  const read = (owner, args = {}) => broker.executeToolCall("get_app_state", { app, allow_renderer_wake: false, ...args }, owner);
  const click = (owner, args = {}) => broker.executeToolCall("click", { app, x: 30, y: 40, click_method: "sky_click", ...args }, owner);
  const drag = (owner) => broker.executeToolCall("drag", { app, from_x: 30, from_y: 40, to_x: 50, to_y: 60 }, owner);
  return { broker, peer, state, read, click, drag, app };
}

function assertCoordinateRefused(result) {
  assert.equal(result.structuredContent?.dispatch, "not_sent", extractResultText(result));
  assert.match(extractResultText(result), /get_app_state/);
}

test("R2-002: parallel sessions cannot borrow the newer window; an explicit reread recovers", async () => {
  const { state, read, click, drag } = makeCoordinateFixture();
  const a = { previewScope: "canvas-a" };
  const b = { previewScope: "canvas-b" };
  assert.equal((await read(a)).isError, false);
  state.wid = 202;
  const [winB, staleClick, staleDrag] = await Promise.all([read(b), click(a), drag(a)]);
  assert.equal(winB.isError, false);
  assertCoordinateRefused(staleClick);
  assertCoordinateRefused(staleDrag);
  assert.deepEqual(state.writes, []);
  assert.equal((await read(a)).isError, false);
  const ok = await click(a);
  assert.equal(ok.structuredContent?.dispatch, "sent", extractResultText(ok));
  assert.deepEqual(state.writes, [["click", 202]]);
});

test("R2-002: no cross-connection, other-generation, stream-only or restarted-peer authority", async () => {
  const { peer, state, read, click } = makeCoordinateFixture();
  const a = { coordinateSession: {} };
  const b = { coordinateSession: {} };
  await read({});
  assertCoordinateRefused(await click({}));
  assertCoordinateRefused(await click(a));
  await read(a);
  assertCoordinateRefused(await click(b));
  await read(b);
  assertCoordinateRefused(await click(a));
  await read(b, { include_ax: false, include_screenshot: true });
  assertCoordinateRefused(await click(b));
  await read(a);
  peer.agentInstanceId = "fixture-2";
  assertCoordinateRefused(await click(a));
  await read(a);
  assertCoordinateRefused(await click(a, { window_id: 909 }));
  assertCoordinateRefused(await click(a, { snapshot_id: "s999" }));
  state.wid = 303;
  assertCoordinateRefused(await click(a));
  assert.deepEqual(state.writes, []);
});

test("R2-002 / R2-017: recycled PID and unknown launch generation do not authorize writes", async () => {
  const { state, read, click } = makeCoordinateFixture();
  const a = { previewScope: "canvas-a" };
  await read(a);
  state.token = `${process.pid}:2.000002`;
  assertCoordinateRefused(await click(a));
  await read(a);
  state.token = null;
  assertCoordinateRefused(await click(a));
  await read(a);
  assertCoordinateRefused(await click(a));
  assert.deepEqual(state.writes, []);
});

test("R2-002: a peer invalidation at the final pre-write hook blocks dispatch", async () => {
  const { broker, state, read, click } = makeCoordinateFixture();
  const a = { previewScope: "canvas-a" };
  await read(a);
  let checks = 0;
  state.beforeWrite = () => { checks++; broker.registry.invalidateActionScreenshots(); };
  assertCoordinateRefused(await click(a));
  assert.equal(checks, 1);
  assert.deepEqual(state.writes, []);
});
