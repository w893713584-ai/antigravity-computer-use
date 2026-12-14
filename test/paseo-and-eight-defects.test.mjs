import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import test from "node:test";

import { BrokerRpcClient } from "../src/broker-client.mjs";
import { ComputerUseBrokerServer } from "../src/broker-sidecar.mjs";
import {
  PROJECT_ROOT,
  REPL_MAX_RESULT_BYTES,
  RUNTIME_FINGERPRINT_FILES,
  SIDECAR_PILL_MARKDOWN,
  UI_HTML_PATH,
  buildLocalHttpOneTimePillHint,
  detectBrokerHostContext,
  detectMcpHost,
  formatLocalHttpLiveViewUrl,
  isLocalHttpPreviewHost,
  resolvePreviewScope,
} from "../src/constants.mjs";
import { getServerInstructions, getStaticFallbackTools } from "../src/mcp-server.mjs";
import { VERIFY_STATE_MCP_TOOL } from "../src/state-verifier.mjs";
import {
  getReplServerInstructions,
  getReplToolDefinitions,
  truncateMcpResultTo256KiB,
} from "../src/repl-schema.mjs";
import { installCodexComputerUse } from "../scripts/installer-lib.mjs";
import { runDoctor, runPermissionGuide } from "../scripts/open-permissions.mjs";

function makeShortTmpDir(prefix = "cua-d8-") {
  return mkdtempSync(path.join("/tmp", prefix));
}

function makeMiniJpeg(markerByte = 0x11) {
  return Buffer.from([
    0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x03, 0x20, 0x05, 0x00, 0x01, 0x01, markerByte, 0x00,
    0xff, 0xd9,
  ]).toString("base64");
}

function startStdioMcpProcess(scriptRelPath, env = {}) {
  const child = spawn(process.execPath, [path.join(PROJECT_ROOT, scriptRelPath)], {
    env: { ...process.env, ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let buf = "";
  const waiters = new Map();
  const responses = [];
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buf += chunk;
    for (;;) {
      const nl = buf.indexOf("\n");
      if (nl < 0) break;
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      responses.push(msg);
      const w = waiters.get(String(msg.id));
      if (w) {
        waiters.delete(String(msg.id));
        clearTimeout(w.timer);
        w.resolve(msg);
      }
    }
  });
  let nextId = 1;
  const call = (method, params = {}, timeoutMs = 8000) => {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        waiters.delete(String(id));
        reject(new Error(`MCP stdio ${method} (id=${id}) timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      waiters.set(String(id), { resolve, reject, timer });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  };
  const close = async () => {
    try {
      child.stdin.end();
    } catch {}
    await new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) return resolve();
      const t = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {}
        resolve();
      }, 1500);
      child.once("exit", () => {
        clearTimeout(t);
        resolve();
      });
    });
  };
  return { child, call, close, responses };
}

function createFakeUdsBroker(socketPath, handler) {
  const sockets = new Set();
  const server = net.createServer((conn) => {
    sockets.add(conn);
    conn.setEncoding("utf8");
    let buf = "";
    conn.on("close", () => sockets.delete(conn));
    conn.on("data", (chunk) => {
      buf += chunk;
      for (;;) {
        const nl = buf.indexOf("\n");
        if (nl < 0) break;
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        Promise.resolve(handler(msg, conn)).then((res) => {
          if (res === undefined || msg.id === undefined) return;
          if (!conn.destroyed && conn.writable) {
            conn.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, ...res })}\n`);
          }
        });
      }
    });
  });
  return {
    server,
    async start() {
      rmSync(socketPath, { force: true });
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(socketPath, resolve);
      });
    },
    destroyAllClients() {
      for (const s of sockets) {
        try {
          s.destroy();
        } catch {}
      }
      sockets.clear();
    },
    async close() {
      this.destroyAllClients();
      await new Promise((resolve) => server.close(() => resolve()));
      rmSync(socketPath, { force: true });
    },
  };
}

function openSseStream(urlStr) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const req = http.get(
      { hostname: u.hostname, port: u.port, path: `${u.pathname}${u.search}` },
      (res) => {
        const events = [];
        let buf = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          buf += chunk;
          for (;;) {
            const sep = buf.indexOf("\n\n");
            if (sep < 0) break;
            const block = buf.slice(0, sep);
            buf = buf.slice(sep + 2);
            let event = "message";
            let data = "";
            for (const line of block.split("\n")) {
              if (line.startsWith("event:")) event = line.slice(6).trim();
              else if (line.startsWith("data:")) data += line.slice(5).trim();
            }
            if (data) {
              try {
                events.push({ event, data: JSON.parse(data) });
              } catch {
                events.push({ event, data });
              }
            }
          }
        });
        resolve({
          statusCode: res.statusCode,
          events,
          close() {
            try {
              req.destroy();
              res.destroy();
            } catch {}
          },
        });
      }
    );
    req.on("error", reject);
  });
}

test("Defect #1 & #2 & #3: Paseo host detection, local HTTP preview instructions/tools, host TCC context, and installer GEMINI.md preservation", async () => {
  // #1: Paseo host detection across env vars, bundle ID, XPC service, clientInfo, explicit override
  assert.equal(detectMcpHost({ AGY_CUA_HOST: "paseo" }), "paseo");
  assert.equal(detectMcpHost({ PASEO_AGENT_ID: "agent-123" }), "paseo");
  assert.equal(detectMcpHost({ PASEO_HOME: "/Users/test/.paseo" }), "paseo");
  assert.equal(detectMcpHost({ PASEO_WORKSPACE_ID: "ws-1" }), "paseo");
  assert.equal(detectMcpHost({ __CFBundleIdentifier: "sh.paseo.desktop" }), "paseo");
  assert.equal(
    detectMcpHost({ XPC_SERVICE_NAME: "application.sh.paseo.desktop.12345" }),
    "paseo"
  );
  assert.equal(detectMcpHost({}, { name: "paseo-desktop" }), "paseo");
  assert.equal(isLocalHttpPreviewHost("paseo"), true);
  assert.equal(isLocalHttpPreviewHost("t3"), true);
  assert.equal(isLocalHttpPreviewHost("antigravity"), false);

  // Scoped URL & hint formatting
  const scope = resolvePreviewScope({ PASEO_AGENT_ID: "agent-xyz" }, "fallback-id");
  assert.equal(scope, "paseo:agent-xyz");
  const paseoUrl = formatLocalHttpLiveViewUrl(60111, "tok_paseo", scope);
  assert.equal(paseoUrl, "http://127.0.0.1:60111/?token=tok_paseo&scope=paseo%3Aagent-xyz");
  const paseoHint = buildLocalHttpOneTimePillHint(60111, "tok_paseo", {
    host: "paseo",
    previewScope: scope,
  });
  assert.match(paseoHint, /in Paseo/);
  assert.ok(paseoHint.includes(paseoUrl));
  assert.equal(paseoHint.includes("sidecar://"), false);

  // Instructions and tool descriptions must never emit sidecar:// for Paseo
  const mcpInst = getServerInstructions({ host: "paseo" });
  assert.match(mcpInst, /in Paseo/);
  assert.equal(mcpInst.includes(SIDECAR_PILL_MARKDOWN), false);
  const replInst = getReplServerInstructions({ host: "paseo" });
  assert.match(replInst, /in Paseo/);
  assert.equal(replInst.includes(SIDECAR_PILL_MARKDOWN), false);
  const fallbackTools = getStaticFallbackTools({ host: "paseo" });
  assert.equal(fallbackTools.some((t) => t.description.includes("sidecar://")), false);
  const replTools = getReplToolDefinitions({ host: "paseo" });
  assert.equal(replTools.some((t) => t.description.includes("sidecar://")), false);

  // #2: Broker host TCC context & permission guide/UI Paseo coverage
  const paseoHostCtx = detectBrokerHostContext({ PASEO_AGENT_ID: "agent-1" });
  assert.equal(paseoHostCtx.host, "paseo");
  assert.equal(paseoHostCtx.hostAppName, "Paseo.app");
  assert.equal(paseoHostCtx.standalone, true);

  const uiHtml = readFileSync(UI_HTML_PATH, "utf8");
  assert.match(uiHtml, /Paseo/);
  assert.match(uiHtml, /previewScope/);

  const tmpDir = makeShortTmpDir("cua-perm-paseo-");
  try {
    const helperApp = path.join(tmpDir, "CUADesktopHelper.app");
    const helperBinDir = path.join(helperApp, "Contents", "MacOS");
    mkdirSync(helperBinDir, { recursive: true });
    writeFileSync(path.join(helperBinDir, "CUADesktopHelper"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const logs = [];
    await runPermissionGuide({
      platform: "darwin",
      helperAppPath: helperApp,
      register: false,
      open: false,
      paseoInstalled: true,
      env: { PASEO_AGENT_ID: "agent-1" },
      log: (line) => logs.push(String(line)),
      execFileAsyncFn: async () => ({
        stdout: JSON.stringify({
          ok: true,
          accessibility: true,
          screenRecording: true,
          inputMonitoring: false,
        }),
      }),
    });
    assert.ok(
      logs.some((l) => l.includes("Paseo.app")),
      "permissions:guide must remind Paseo users about Paseo.app TCC permissions"
    );

    // #3: Installer preserves Paseo / T3 local HTTP rule in ~/.gemini/config/GEMINI.md
    const fakeHome = path.join(tmpDir, "home");
    const geminiCfg = path.join(fakeHome, ".gemini", "config");
    const fakeInstallDir = path.join(fakeHome, ".gemini", "codex-style-computer-use");
    const fakeOcuBinDir = path.join(
      fakeInstallDir,
      "node_modules",
      "open-computer-use",
      "dist",
      "Open Computer Use.app",
      "Contents",
      "MacOS"
    );
    mkdirSync(geminiCfg, { recursive: true });
    mkdirSync(fakeOcuBinDir, { recursive: true });
    writeFileSync(path.join(fakeOcuBinDir, "OpenComputerUse"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    writeFileSync(
      path.join(geminiCfg, "GEMINI.md"),
      "<!-- BEGIN CODEX-STYLE-COMPUTER-USE -->\nold block\n<!-- END CODEX-STYLE-COMPUTER-USE -->\n"
    );
    await installCodexComputerUse({
      sourceRoot: PROJECT_ROOT,
      homeDir: fakeHome,
      installDir: fakeInstallDir,
      skipDoctor: true,
      skipProcessKill: true,
      skipNativeSelfTest: true,
      liveRpcFn: async () => false,
      log: () => {},
    });
    const installedGeminiMd = readFileSync(path.join(geminiCfg, "GEMINI.md"), "utf8");
    assert.match(installedGeminiMd, /Paseo \/ T3 Code/);
    assert.match(installedGeminiMd, /本地 HTTP 实时小窗链接/);
    assert.match(installedGeminiMd, /sidecar:\/\/computer-use-preview\//);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Defect #4 & #8: sidecar/info failure recovery, broker restart port/token refresh, and oversized 256KiB first JS result preserves pill link", async () => {
  // Unit-level 256 KiB truncation preservation check
  const bigText = "A".repeat(REPL_MAX_RESULT_BYTES + 20_000);
  const pillText = buildLocalHttpOneTimePillHint(60111, "tok1", {
    host: "paseo",
    previewScope: "paseo:a1",
  });
  const clamped = truncateMcpResultTo256KiB(
    { isError: false, content: [{ type: "text", text: bigText }] },
    REPL_MAX_RESULT_BYTES,
    { pinnedTailItems: [{ type: "text", text: pillText }] }
  );
  assert.ok(Buffer.byteLength(JSON.stringify(clamped), "utf8") <= REPL_MAX_RESULT_BYTES);
  assert.ok(
    clamped.content.some((c) => c.type === "text" && c.text.includes(pillText)),
    "Pinned one-time pill hint MUST survive 256 KiB truncation"
  );

  // End-to-end stdio test against fake broker for BOTH mcp-server.mjs and mcp-repl-server.mjs
  const dir = makeShortTmpDir("cua-d48-");
  const sockPath = path.join(dir, "broker.sock");
  let sidecarFailFirst = true;
  let currentWebPort = 61001;
  let currentToken = "tok-v1";
  let currentBootId = "boot-1";
  const seenLiveUrlsInRepl = [];

  let broker = createFakeUdsBroker(sockPath, async (msg) => {
    if (msg.method === "sidecar/info") {
      if (sidecarFailFirst) {
        sidecarFailFirst = false;
        return { error: { code: -32000, message: "simulated cold-start busy" } };
      }
      return {
        result: {
          webPort: currentWebPort,
          uiToken: currentToken,
          brokerBootId: currentBootId,
          previewScope: msg.params?.previewScope || "scope-test",
        },
      };
    }
    if (msg.method === "tools/call") {
      return {
        result: {
          isError: false,
          content: [{ type: "text", text: `ok:${msg.params?.name}` }],
        },
      };
    }
    if (msg.method === "repl/run") {
      if (msg.params?.liveViewUrl || msg.params?.t3LiveUrl) {
        seenLiveUrlsInRepl.push(msg.params.liveViewUrl || msg.params.t3LiveUrl);
      }
      const huge = msg.params?.code === "HUGE";
      return {
        result: {
          isError: false,
          content: [{ type: "text", text: huge ? "X".repeat(REPL_MAX_RESULT_BYTES + 16_000) : "ok:js" }],
        },
      };
    }
    return { result: { ok: true } };
  });

  await broker.start();

  const mcp = startStdioMcpProcess("src/mcp-server.mjs", {
    AGY_CUA_BROKER_SOCK: sockPath,
    AGY_CUA_HOST: "paseo",
    AGY_CUA_PREVIEW_SCOPE: "paseo:sess1",
  });
  const repl = startStdioMcpProcess("src/mcp-repl-server.mjs", {
    AGY_CUA_BROKER_SOCK: sockPath,
    AGY_CUA_HOST: "paseo",
    AGY_CUA_PREVIEW_SCOPE: "paseo:sess1",
  });

  try {
    await mcp.call("initialize", { protocolVersion: "2025-06-18", clientInfo: { name: "paseo" } });
    await repl.call("initialize", { protocolVersion: "2025-06-18", clientInfo: { name: "paseo" } });

    // 1. Structured MCP: Call 1 sidecar/info fails -> gets fallback WITHOUT locking cache
    const mcpCall1 = await mcp.call("tools/call", { name: "list_apps", arguments: {} });
    const text1 = mcpCall1.result.content.map((c) => c.text).join("\n");
    assert.match(text1, /running in Paseo background mode/);
    assert.equal(text1.includes("sidecar://"), false);

    // 2. Structured MCP: Call 2 sidecar/info succeeds -> BACKFILLS the real Paseo HTTP URL!
    const mcpCall2 = await mcp.call("tools/call", { name: "list_apps", arguments: {} });
    const text2 = mcpCall2.result.content.map((c) => c.text).join("\n");
    assert.ok(
      text2.includes("http://127.0.0.1:61001/?token=tok-v1&scope=paseo%3Asess1"),
      `Expected backfilled URL on call 2, got: ${text2}`
    );

    // 3. Structured MCP: Call 3 on same broker -> does NOT repeat URL
    const mcpCall3 = await mcp.call("tools/call", { name: "list_apps", arguments: {} });
    const text3 = mcpCall3.result.content.map((c) => c.text).join("\n");
    assert.equal(text3.includes("http://127.0.0.1:61001/"), false);

    // 4. REPL MCP: First JS call has pre-run sidecar/info failure AND returns >256 KiB output ->
    //    post-run sidecar/info recovery MUST fetch URL AND preserve it inside 256 KiB!
    sidecarFailFirst = true;
    const replHuge = await repl.call("tools/call", { name: "js", arguments: { code: "HUGE" } });
    assert.ok(
      Buffer.byteLength(JSON.stringify(replHuge.result), "utf8") <= REPL_MAX_RESULT_BYTES,
      "Oversized JS result must still respect 256 KiB limit"
    );
    const replHugeText = replHuge.result.content.map((c) => c.text).join("\n");
    assert.ok(
      replHugeText.includes("http://127.0.0.1:61001/?token=tok-v1&scope=paseo%3Asess1"),
      `Expected live link to survive 256 KiB truncation, got tail: ${replHugeText.slice(-300)}`
    );

    // 5. Simulate broker restart on a NEW webPort & uiToken!
    currentWebPort = 62002;
    currentToken = "tok-v2";
    currentBootId = "boot-2";
    broker.destroyAllClients();
    await new Promise((r) => setTimeout(r, 80));

    // Both MCP servers must refresh cache and emit the NEW URL (and REPL must pass NEW URL to repl/run!)
    const mcpAfterRestart = await mcp.call("tools/call", { name: "list_apps", arguments: {} });
    const mcpRestartText = mcpAfterRestart.result.content.map((c) => c.text).join("\n");
    assert.ok(
      mcpRestartText.includes("http://127.0.0.1:62002/?token=tok-v2&scope=paseo%3Asess1"),
      `Expected refreshed URL after broker restart in mcp-server, got: ${mcpRestartText}`
    );

    const replAfterRestart = await repl.call("tools/call", { name: "js", arguments: { code: "OK" } });
    const replRestartText = replAfterRestart.result.content.map((c) => c.text).join("\n");
    assert.ok(
      replRestartText.includes("http://127.0.0.1:62002/?token=tok-v2&scope=paseo%3Asess1"),
      `Expected refreshed URL after broker restart in mcp-repl-server, got: ${replRestartText}`
    );
    assert.equal(
      seenLiveUrlsInRepl[seenLiveUrlsInRepl.length - 1],
      "http://127.0.0.1:62002/?token=tok-v2&scope=paseo%3Asess1",
      "mcp-repl-server must pass refreshed liveViewUrl to repl/run after broker restart"
    );
  } finally {
    await mcp.close();
    await repl.close();
    await broker.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Defect #5: Two concurrent sessions maintain isolated mini-window preview targets, frames, and SSE streams", async () => {
  const dir = makeShortTmpDir("cua-d5-");
  const sockPath = path.join(dir, "broker.sock");
  const token = "scope-secret-token";
  const jpegA = makeMiniJpeg(0x11);
  const jpegB = makeMiniJpeg(0x22);

  const peer = {
    agentInstanceId: "fake-peer-scope",
    async listTools() {
      return {
        tools: [
          { name: "list_apps", description: "List apps", inputSchema: { type: "object", properties: {} } },
          {
            name: "get_app_state",
            description: "Get app state",
            inputSchema: { type: "object", properties: { app: { type: "string" } } },
          },
          {
            name: "query",
            description: "Query AX",
            inputSchema: { type: "object", properties: { app: { type: "string" } } },
          },
        ],
      };
    },
    async callTool(name, args = {}) {
      if (name === "list_apps") {
        return {
          isError: false,
          content: [
            {
              type: "text",
              text: "AppAlpha — com.example.alpha [running]\nAppBeta — com.example.beta [running]",
            },
          ],
        };
      }
      if (name === "get_app_state") {
        const isA = String(args.app || "").includes("alpha");
        return {
          isError: false,
          content: [
            {
              type: "text",
              text: isA
                ? `App=com.example.alpha (pid ${process.pid})\nWindow: "Alpha Window", App: AppAlpha.\n\t1 button A`
                : `App=com.example.beta (pid ${process.pid})\nWindow: "Beta Window", App: AppBeta.\n\t1 button B`,
            },
            { type: "image", mimeType: "image/jpeg", data: isA ? jpegA : jpegB },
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
    socketPath: sockPath,
    infoPath: null,
    actionPeer: peer,
    streamPeer: peer,
    axBridge: { enabled: false, setSyntheticEventTag() {}, close: async () => {} },
    desktopHelperClient: null,
    launchHelperOnStart: false,
    permissionsFn: async () => ({ platform: "darwin", accessibility: true, screenRecording: true }),
  });

  const { webPort } = await broker.start();
  const clientA = new BrokerRpcClient({
    socketPath: sockPath,
    autoSpawn: false,
    previewScope: "paseo:session-A",
  });
  const clientB = new BrokerRpcClient({
    socketPath: sockPath,
    autoSpawn: false,
    previewScope: "paseo:session-B",
  });

  let sseA = null;
  let sseB = null;
  try {
    sseA = await openSseStream(
      `http://127.0.0.1:${webPort}/api/events?token=${token}&scope=${encodeURIComponent("paseo:session-A")}`
    );
    sseB = await openSseStream(
      `http://127.0.0.1:${webPort}/api/events?token=${token}&scope=${encodeURIComponent("paseo:session-B")}`
    );

    // Session A observes AppAlpha
    const resA = await clientA.request("tools/call", {
      name: "get_app_state",
      arguments: { app: "com.example.alpha" },
      source: "ai",
    });
    assert.equal(resA.isError, false);

    // Session B observes AppBeta
    const resB = await clientB.request("tools/call", {
      name: "get_app_state",
      arguments: { app: "com.example.beta" },
      source: "ai",
    });
    assert.equal(resB.isError, false);

    await new Promise((r) => setTimeout(r, 80));

    // HTTP /api/state?scope=... must remain completely isolated!
    const stateAHttp = await (
      await fetch(`http://127.0.0.1:${webPort}/api/state?token=${token}&scope=paseo%3Asession-A`)
    ).json();
    const stateBHttp = await (
      await fetch(`http://127.0.0.1:${webPort}/api/state?token=${token}&scope=paseo%3Asession-B`)
    ).json();
    assert.equal(stateAHttp.activeApp, "com.example.alpha");
    assert.equal(stateAHttp.windowTitle, "Alpha Window");
    assert.equal(stateBHttp.activeApp, "com.example.beta");
    assert.equal(stateBHttp.windowTitle, "Beta Window");

    // UDS RPC state/get must also reflect each client's own preview scope!
    const stateARpc = await clientA.request("state/get", {});
    const stateBRpc = await clientB.request("state/get", {});
    assert.equal(stateARpc.activeApp, "com.example.alpha");
    assert.equal(stateBRpc.activeApp, "com.example.beta");

    // HTTP /api/frame.jpg?scope=... must serve each session's own JPEG bytes!
    const frameA = Buffer.from(
      await (
        await fetch(`http://127.0.0.1:${webPort}/api/frame.jpg?token=${token}&scope=paseo%3Asession-A`)
      ).arrayBuffer()
    );
    const frameB = Buffer.from(
      await (
        await fetch(`http://127.0.0.1:${webPort}/api/frame.jpg?token=${token}&scope=paseo%3Asession-B`)
      ).arrayBuffer()
    );
    assert.deepEqual(frameA, Buffer.from(jpegA, "base64"));
    assert.deepEqual(frameB, Buffer.from(jpegB, "base64"));

    // Session A's SSE stream must NEVER receive Session B's activeApp!
    const leakedToA = sseA.events.filter(
      (e) =>
        (e.event === "state" && e.data?.activeApp === "com.example.beta") ||
        (e.event === "action" && e.data?.targetApp === "com.example.beta")
    );
    assert.deepEqual(leakedToA, [], "Session B state/action events must NEVER leak into Session A SSE");
  } finally {
    sseA?.close();
    sseB?.close();
    await clientA.close();
    await clientB.close();
    await broker.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Defect #6: Observational get_app_state and query never launch stopped apps when allow_launch is false or omitted", async () => {
  const dir = makeShortTmpDir("cua-d6-");
  const sockPath = path.join(dir, "broker.sock");
  const peerCalls = [];

  const peer = {
    agentInstanceId: "fake-peer-d6",
    async listTools() {
      return {
        tools: [
          { name: "list_apps", description: "List apps", inputSchema: { type: "object", properties: {} } },
          {
            name: "get_app_state",
            description: "Get app state",
            inputSchema: { type: "object", properties: { app: { type: "string" } } },
          },
          {
            name: "query",
            description: "Query AX",
            inputSchema: { type: "object", properties: { app: { type: "string" } } },
          },
        ],
      };
    },
    async callTool(name, args = {}) {
      peerCalls.push({ name, args });
      if (name === "list_apps") {
        return {
          isError: false,
          content: [{ type: "text", text: "Finder — com.apple.finder [running]" }],
        };
      }
      return { isError: false, content: [{ type: "text", text: '{"matches":[]}' }] };
    },
    close() {},
  };

  const broker = new ComputerUseBrokerServer({
    webPort: 0,
    uiToken: "d6-tok",
    socketPath: sockPath,
    infoPath: null,
    actionPeer: peer,
    streamPeer: peer,
    axBridge: { enabled: false, setSyntheticEventTag() {}, close: async () => {} },
    desktopHelperClient: null,
    launchHelperOnStart: false,
    permissionsFn: async () => ({ platform: "darwin", accessibility: true, screenRecording: true }),
  });

  await broker.start();
  const client = new BrokerRpcClient({ socketPath: sockPath, autoSpawn: false });

  try {
    // 1. tools/list advertises allow_launch (default false) on get_app_state & query
    const toolsList = await client.request("tools/list", { host: "paseo" });
    const getAppStateTool = toolsList.tools.find((t) => t.name === "get_app_state");
    const queryTool = toolsList.tools.find((t) => t.name === "query");
    assert.equal(getAppStateTool.inputSchema.properties.allow_launch.default, false);
    assert.equal(queryTool.inputSchema.properties.allow_launch.default, false);
    assert.equal(getAppStateTool.description.includes("sidecar://"), false);

    // 2. get_app_state with allow_launch: false on stopped app -> returns error immediately, never calls peer get_app_state
    const r1 = await client.request("tools/call", {
      name: "get_app_state",
      arguments: { app: "com.nonexistent.NotRunningApp", allow_launch: false },
      source: "ai",
    });
    assert.equal(r1.isError, true);
    assert.match(r1.content[0].text, /not running/i);

    // 3. get_app_state with omitted allow_launch on stopped app -> also read-only, never launches
    const r2 = await client.request("tools/call", {
      name: "get_app_state",
      arguments: { app: "com.nonexistent.NotRunningApp" },
      source: "ai",
    });
    assert.equal(r2.isError, true);
    assert.match(r2.content[0].text, /not running/i);

    // 4. query with allow_launch: false and omitted on stopped app -> never launches, never calls peer query
    const r3 = await client.request("tools/call", {
      name: "query",
      arguments: { app: "com.nonexistent.NotRunningApp", text: "OK", allow_launch: false },
      source: "ai",
    });
    assert.equal(r3.isError, true);
    assert.match(r3.content[0].text, /not running/i);

    const r4 = await client.request("tools/call", {
      name: "query",
      arguments: { app: "com.nonexistent.NotRunningApp", text: "OK" },
      source: "ai",
    });
    assert.equal(r4.isError, true);
    assert.match(r4.content[0].text, /not running/i);

    // Only list_apps checks should have hit actionPeer — zero get_app_state / query dispatches!
    assert.equal(
      peerCalls.some((c) => c.name === "get_app_state" || c.name === "query"),
      false,
      `Expected no get_app_state/query dispatch to native peer when app is stopped, saw: ${JSON.stringify(peerCalls)}`
    );

    // 5. Running app with allow_launch: false strips allow_launch before hitting native peer
    await client.request("tools/call", {
      name: "query",
      arguments: { app: "com.apple.finder", text: "Go", allow_launch: false },
      source: "ai",
    });
    const lastQueryCall = peerCalls.filter((c) => c.name === "query").pop();
    assert.ok(lastQueryCall);
    assert.equal("allow_launch" in lastQueryCall.args, false);
  } finally {
    await client.close();
    await broker.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Defect #7: Disconnect after mutating click or js dispatch marks WRITE_OUTCOME_UNKNOWN / sent_unknown without replaying", async () => {
  const dir = makeShortTmpDir("cua-d7-");
  const sockPath = path.join(dir, "broker.sock");
  let clickCount = 0;
  let jsCount = 0;

  const broker = createFakeUdsBroker(sockPath, (msg, conn) => {
    if (msg.method === "sidecar/info") {
      return { result: { webPort: 61234, uiToken: "tok" } };
    }
    if (msg.method === "tools/call" && msg.params?.name === "click") {
      clickCount += 1;
      // Drop connection AFTER receiving the mutating request
      conn.destroy();
      return undefined;
    }
    if (msg.method === "repl/run") {
      jsCount += 1;
      conn.destroy();
      return undefined;
    }
    return { result: { ok: true } };
  });
  await broker.start();

  // Direct BrokerRpcClient check
  const directClient = new BrokerRpcClient({ socketPath: sockPath, autoSpawn: false });
  const mcp = startStdioMcpProcess("src/mcp-server.mjs", {
    AGY_CUA_BROKER_SOCK: sockPath,
    AGY_CUA_HOST: "paseo",
  });
  const repl = startStdioMcpProcess("src/mcp-repl-server.mjs", {
    AGY_CUA_BROKER_SOCK: sockPath,
    AGY_CUA_HOST: "paseo",
  });

  try {
    await assert.rejects(
      () =>
        directClient.request("tools/call", {
          name: "click",
          arguments: { app: "com.apple.finder", x: 10, y: 10 },
          source: "ai",
        }),
      (err) =>
        err?.code === "WRITE_OUTCOME_UNKNOWN" &&
        err?.deliveryState === "sent_unknown" &&
        err?.dispatched === true &&
        err?.safeToRetry === false &&
        /WRITE_OUTCOME_UNKNOWN/.test(err.message)
    );
    assert.equal(clickCount, 1, "Dispatched mutating click must NEVER replay on disconnect");

    // Structured MCP stdio server must return structured WRITE_OUTCOME_UNKNOWN error result
    await mcp.call("initialize", { protocolVersion: "2025-06-18", clientInfo: { name: "paseo" } });
    const mcpClickRes = await mcp.call("tools/call", {
      name: "click",
      arguments: { app: "com.apple.finder", x: 10, y: 10 },
    });
    assert.equal(clickCount, 2, "MCP click must be dispatched once without replay");
    assert.equal(mcpClickRes.result?.isError, true);
    assert.equal(mcpClickRes.result?.code, "WRITE_OUTCOME_UNKNOWN");
    assert.equal(mcpClickRes.result?.deliveryState, "sent_unknown");
    assert.equal(mcpClickRes.result?.safeToRetry, false);
    assert.match(mcpClickRes.result.content[0].text, /WRITE_OUTCOME_UNKNOWN/);
    assert.match(mcpClickRes.result.content[0].text, /sent_unknown/);

    // REPL MCP stdio server must return structured WRITE_OUTCOME_UNKNOWN error result
    await repl.call("initialize", { protocolVersion: "2025-06-18", clientInfo: { name: "paseo" } });
    const replJsRes = await repl.call("tools/call", {
      name: "js",
      arguments: { code: "await cua.listApps()" },
    });
    assert.equal(jsCount, 1, "MCP js must be dispatched once without replay");
    assert.equal(replJsRes.result?.isError, true);
    assert.equal(replJsRes.result?.code, "WRITE_OUTCOME_UNKNOWN");
    assert.equal(replJsRes.result?.deliveryState, "sent_unknown");
    assert.equal(replJsRes.result?.safeToRetry, false);
    assert.match(replJsRes.result.content[0].text, /WRITE_OUTCOME_UNKNOWN/);
    assert.match(replJsRes.result.content[0].text, /sent_unknown/);
  } finally {
    await directClient.close();
    await mcp.close();
    await repl.close();
    await broker.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M4 read-write boundaries: allow_renderer_wake=false reconnects on broker disconnect while default wake and invoke_menu never replay, and REPL excludes invoke_menu", async () => {
  const dir = makeShortTmpDir("cua-m4-rw-");
  const sockPath = path.join(dir, "broker.sock");
  let noWakeCalls = 0;
  let wakeCalls = 0;
  let menuCalls = 0;

  const broker = createFakeUdsBroker(sockPath, (msg, conn) => {
    if (msg.method === "sidecar/info") {
      return { result: { webPort: 0, uiToken: "t", brokerBootId: "b-m4" } };
    }
    if (msg.method === "tools/call") {
      const toolName = msg.params?.name;
      const toolArgs = msg.params?.arguments || {};
      if (toolName === "get_app_state" && toolArgs.allow_renderer_wake === false) {
        noWakeCalls += 1;
        if (noWakeCalls === 1) {
          conn.destroy();
          return undefined;
        }
        return { result: { isError: false, content: [{ type: "text", text: "strict-read-ok" }] } };
      }
      if (toolName === "get_app_state") {
        wakeCalls += 1;
        conn.destroy();
        return undefined;
      }
      if (toolName === "invoke_menu") {
        menuCalls += 1;
        conn.destroy();
        return undefined;
      }
    }
    return { result: { ok: true } };
  });
  await broker.start();
  const client = new BrokerRpcClient({ socketPath: sockPath, autoSpawn: false });

  try {
    // 1. Strict read-only get_app_state(allow_renderer_wake: false) auto-replays after disconnect
    const readRes = await client.request("tools/call", {
      name: "get_app_state",
      arguments: { app: "com.apple.finder", allow_renderer_wake: false },
      source: "ai",
    });
    assert.equal(noWakeCalls, 2);
    assert.equal(readRes.content[0].text, "strict-read-ok");

    // 2. Default get_app_state(include_ax: true, wake allowed) fails closed as WRITE_OUTCOME_UNKNOWN without replay
    await assert.rejects(
      () =>
        client.request("tools/call", {
          name: "get_app_state",
          arguments: { app: "com.apple.finder" },
          source: "ai",
        }),
      (err) => err?.code === "WRITE_OUTCOME_UNKNOWN" && err?.deliveryState === "sent_unknown"
    );
    assert.equal(wakeCalls, 1);

    // 3. invoke_menu fails closed as WRITE_OUTCOME_UNKNOWN without replay
    await assert.rejects(
      () =>
        client.request("tools/call", {
          name: "invoke_menu",
          arguments: { app: "com.apple.finder", window_id: 55, path: ["File", "Save"] },
          source: "ai",
        }),
      (err) => err?.code === "WRITE_OUTCOME_UNKNOWN" && err?.deliveryState === "sent_unknown"
    );
    assert.equal(menuCalls, 1);

    // 4. invoke_menu is ONLY on main MCP static/broker tools, never REPL JS docs/tools
    const replTools = getReplToolDefinitions({ host: "paseo" });
    assert.equal(replTools.some((t) => /invoke_menu|invokeMenu/.test(JSON.stringify(t))), false);

    // 5. Review #7 & Post-Review #5: cua.getApp hitting WRITE_OUTCOME_UNKNOWN terminates REPL child,
    // wipes state, and attributes receipt to get_app_state (never an earlier mutation on AppA)
    const { StrictReplSessionManager } = await import("../src/repl-runner.mjs");
    const { TakeoverController } = await import("../src/takeover-controller.mjs");
    const mockBroker = {
      takeoverController: new TakeoverController(),
      registry: {
        getMeta: (targetApp) => ({
          pid: process.pid,
          bundleId: targetApp || "com.apple.finder",
          processToken: `${process.pid}:1`,
          windowId: targetApp === "com.example.AppA" ? 91 : 1,
        }),
      },
      async executeToolCall(name) {
        if (name === "get_app_state") {
          return {
            isError: true,
            code: "WRITE_OUTCOME_UNKNOWN",
            deliveryState: "sent_unknown",
            content: [{ type: "text", text: "wake outcome unknown" }],
          };
        }
        return { isError: false, content: [{ type: "text", text: "ok" }] };
      },
    };
    const { SCRIPT_RUNNER_BIN_PATH } = await import("../src/constants.mjs");
    const replMgr = new StrictReplSessionManager({
      broker: mockBroker,
      scriptRunnerBinPath: SCRIPT_RUNNER_BIN_PATH,
      verifyRunner: false,
    });
    try {
      const tInit = await replMgr.run("m4-getapp-unk", { code: `var survivingBinding = 42; nodeRepl.write("ok");` });
      assert.equal(tInit.isError, false);
      const tUnk = await replMgr.run("m4-getapp-unk", {
        code: [
          `const appA = await cua.getApp("com.example.AppA", { initialState: false });`,
          `await appA.pressKey("Return");`,
          `try { await cua.getApp("com.apple.finder"); nodeRepl.write("SURVIVED"); } catch (e) { nodeRepl.write("CAUGHT"); }`,
        ].join("\n"),
      });
      assert.equal(tUnk.isError, true);
      assert.match(tUnk.content.map((c) => c.text).join("\n"), /WRITE_OUTCOME_UNKNOWN/);
      assert.equal(tUnk.content.some((c) => /SURVIVED|CAUGHT/.test(c.text)), false);
      assert.equal(tUnk.structuredContent?.route, "get_app_state");
      assert.equal(tUnk.structuredContent?.target?.bundleId, "com.apple.finder");
      const tAfter = await replMgr.run("m4-getapp-unk", { code: `nodeRepl.write(typeof survivingBinding);` });
      assert.equal(tAfter.content[0].text, "undefined");
    } finally {
      await replMgr.closeAll();
    }
  } finally {
    await client.close();
    await broker.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("P0-1: Scoped fail-closed isolation rejects invalid/conflicting scopes, blocks empty-scope global fallback, and preserves unscoped hosts", async () => {
  const dir = makeShortTmpDir("cua-p01-");
  const sockPath = path.join(dir, "broker.sock");
  const token = "p01-tok";
  const jpegA = makeMiniJpeg(0x31);
  const helperWindowsByPid = {
    10101: [
      {
        pid: 10101,
        windowId: 777,
        layer: 0,
        title: "Alpha Main",
        alpha: 1,
        onScreen: true,
        boundsPt: { x: 0, y: 0, width: 1280, height: 800 },
      },
    ],
    20202: [
      {
        pid: 20202,
        windowId: 888,
        layer: 0,
        title: "Beta Main",
        alpha: 1,
        onScreen: true,
        boundsPt: { x: 0, y: 0, width: 1280, height: 800 },
      },
    ],
  };

  const peer = {
    agentInstanceId: "fake-peer-p01",
    async listTools() {
      return {
        tools: [
          { name: "list_apps", description: "List apps", inputSchema: { type: "object", properties: {} } },
          {
            name: "get_app_state",
            description: "Get app state",
            inputSchema: { type: "object", properties: { app: { type: "string" } } },
          },
          {
            name: "click",
            description: "Click",
            inputSchema: { type: "object", properties: { app: { type: "string" } } },
          },
        ],
      };
    },
    async callTool(name, args = {}) {
      if (name === "list_apps") {
        return {
          isError: false,
          content: [
            {
              type: "text",
              text: "AppAlpha — com.example.alpha [running]\nAppBeta — com.example.beta [running]",
            },
          ],
        };
      }
      if (name === "get_app_state") {
        const isA = String(args.app || "").includes("alpha");
        return {
          isError: false,
          content: [
            {
              type: "text",
              text: isA
                ? "App=com.example.alpha (pid 10101)\nWindow: \"Alpha Main\", App: AppAlpha.\n\t1 AXButton \"A\" Frame: x=10, y=10, w=80, h=24"
                : "App=com.example.beta (pid 20202)\nWindow: \"Beta Main\", App: AppBeta.\n\t1 AXButton \"B\" Frame: x=10, y=10, w=80, h=24",
            },
            { type: "image", mimeType: "image/jpeg", data: jpegA },
          ],
        };
      }
      return { isError: false, content: [{ type: "text", text: "ok" }] };
    },
    close() {},
  };

  let lastWinClickArgs = null;
  const broker = new ComputerUseBrokerServer({
    webPort: 0,
    uiToken: token,
    socketPath: sockPath,
    infoPath: null,
    actionPeer: peer,
    streamPeer: peer,
    axBridge: { enabled: false, setSyntheticEventTag() {}, close: async () => {} },
    desktopHelperClient: {
      available: true,
      videoAvailable: false,
      getDiagnostics: () => ({
        available: true,
        videoAvailable: false,
        capabilities: { screenRecordingPreflight: true },
      }),
      listWindows: async (pid) => helperWindowsByPid[pid] || [],
      probeSecurityPrompts: async () => ({ status: "clear", promptActive: false }),
      captureWindowJpeg: async () => null,
      setTakeoverTargets: async () => {},
      close: async () => {},
    },
    processIdentityFn: async (pid) => ({ pid, processToken: `${pid}:tok`, alive: true }),
    launchHelperOnStart: false,
    permissionsFn: async () => ({ platform: "darwin", accessibility: true, screenRecording: true }),
    windowClickFn: async (opts) => {
      lastWinClickArgs = opts;
      return { delivered: true, method: "window_post", wid: opts.windowId || 888 };
    },
  });

  const { webPort } = await broker.start();
  const clientA = new BrokerRpcClient({
    socketPath: sockPath,
    autoSpawn: false,
    previewScope: "paseo:session-A",
  });
  const clientB = new BrokerRpcClient({
    socketPath: sockPath,
    autoSpawn: false,
    previewScope: "paseo:session-B",
  });

  try {
    // 1. Seed Session A & global state with pinned AppAlpha (windowId=777)
    const selRes = await fetch(
      `http://127.0.0.1:${webPort}/api/select-app?token=${token}&scope=paseo%3Asession-A`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Sidecar-Scope": "paseo:session-A",
        },
        body: JSON.stringify({ app: "com.example.alpha", windowId: 777 }),
      }
    );
    assert.equal(selRes.status, 200, "Matching URL + X-Sidecar-Scope must be accepted");

    await fetch(`http://127.0.0.1:${webPort}/api/select-app?token=${token}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ app: "com.example.alpha", windowId: 777 }),
    });

    // 2. Empty/uninitialized Session B MUST NOT fall back to global state across ANY endpoint or RPC
    const stateBRpcBefore = await clientB.request("state/get", {});
    assert.equal(stateBRpcBefore.scopeId, "paseo:session-B");
    assert.equal(stateBRpcBefore.activeApp, null);
    assert.equal(stateBRpcBefore.pinnedWindowId, null);

    const winBRes = await (
      await fetch(`http://127.0.0.1:${webPort}/api/windows?token=${token}&scope=paseo%3Asession-B`)
    ).json();
    assert.deepEqual(winBRes.windows, []);
    assert.equal(winBRes.pinnedWindowId, null);
    assert.equal(winBRes.targetKey, null);

    const subBRes = await (
      await fetch(
        `http://127.0.0.1:${webPort}/api/video/subscribe?token=${token}&scope=paseo%3Asession-B`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ viewId: "view-B", supportsWebCodecs: false }),
        }
      )
    ).json();
    assert.equal(subBRes.mode, "jpeg");
    assert.equal(subBRes.reason, "no_target_window");
    assert.equal(subBRes.targetKey, null);

    const interactNoAppRes = await fetch(
      `http://127.0.0.1:${webPort}/api/interact?token=${token}&scope=paseo%3Asession-B`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind: "click", normX: 0.5, normY: 0.5 }),
      }
    );
    assert.equal(interactNoAppRes.status, 400);

    const interactBRes = await fetch(
      `http://127.0.0.1:${webPort}/api/interact?token=${token}&scope=paseo%3Asession-B`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ app: "com.example.alpha", kind: "click", normX: 0.5, normY: 0.5 }),
      }
    );
    assert.equal(interactBRes.status, 409);

    const frontBRes = await fetch(
      `http://127.0.0.1:${webPort}/api/bring-to-front?token=${token}&scope=paseo%3Asession-B`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      }
    );
    assert.equal(frontBRes.status, 409);

    // Explicit app in missing/unbound scope must ALSO fail closed (no takeover, pause, or front raise)
    const frontExplicitMissingRes = await fetch(
      `http://127.0.0.1:${webPort}/api/bring-to-front?token=${token}&scope=paseo%3Asession-B`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ app: "com.example.alpha" }),
      }
    );
    assert.equal(frontExplicitMissingRes.status, 409);
    const frontExplicitMissingBody = await frontExplicitMissingRes.json();
    assert.equal(frontExplicitMissingBody.code, "STALE_VIEW");
    assert.equal(broker.takeoverController.paused, false);

    // Scoped settings creates empty scopeRec (activeApp: null); target-dependent calls remain rejected
    const initSettingsC = await fetch(
      `http://127.0.0.1:${webPort}/api/settings?token=${token}&scope=paseo%3Asession-C`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ followAi: false }),
      }
    );
    assert.equal(initSettingsC.status, 200);
    const frontEmptyC = await fetch(
      `http://127.0.0.1:${webPort}/api/bring-to-front?token=${token}&scope=paseo%3Asession-C`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ app: "com.example.alpha" }),
      }
    );
    assert.equal(frontEmptyC.status, 409);
    const keyEmptyC = await fetch(
      `http://127.0.0.1:${webPort}/api/interact?token=${token}&scope=paseo%3Asession-C`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ app: "com.example.alpha", kind: "press_key", key: "Return" }),
      }
    );
    assert.equal(keyEmptyC.status, 409);
    const claimExplicitEmptyC = await fetch(
      `http://127.0.0.1:${webPort}/api/takeover-claim?token=${token}&scope=paseo%3Asession-C`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ app: "com.example.alpha", requireActiveMatch: true }),
      }
    );
    assert.equal(claimExplicitEmptyC.status, 409);
    assert.equal(broker.takeoverController.paused, false);

    // Targetless manual pause/resume and explicit /api/select-app continue working in empty scope C
    const targetlessClaimC = await (
      await fetch(
        `http://127.0.0.1:${webPort}/api/takeover-claim?token=${token}&scope=paseo%3Asession-C`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({}),
        }
      )
    ).json();
    assert.equal(targetlessClaimC.ok, true);
    assert.equal(broker.takeoverController.paused, true);
    await fetch(`http://127.0.0.1:${webPort}/api/settings?token=${token}&scope=paseo%3Asession-C`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ paused: false, expectedPauseEpoch: targetlessClaimC.pauseEpoch }),
    });
    assert.equal(broker.takeoverController.paused, false);
    const selectAppC = await fetch(
      `http://127.0.0.1:${webPort}/api/select-app?token=${token}&scope=paseo%3Asession-C`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ app: "com.example.alpha", windowId: 777 }),
      }
    );
    assert.equal(selectAppC.status, 200);

    // Cross-scope & unscoped viewId ownership protection across /api/video/subscribe and /api/video/control
    const subARes = await fetch(
      `http://127.0.0.1:${webPort}/api/video/subscribe?token=${token}&scope=paseo%3Asession-A`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ viewId: "owned-view-A", supportsWebCodecs: true }),
      }
    );
    assert.equal(subARes.status, 200);
    for (const badScopeQuery of ["&scope=paseo%3Asession-B", ""]) {
      const stealSub = await fetch(
        `http://127.0.0.1:${webPort}/api/video/subscribe?token=${token}${badScopeQuery}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ viewId: "owned-view-A", supportsWebCodecs: true }),
        }
      );
      assert.equal(stealSub.status, 403);
      assert.equal((await stealSub.json()).code, "VIEW_SCOPE_MISMATCH");

      for (const action of ["fallback", "rendered", "unsubscribe"]) {
        const stealCtrl = await fetch(
          `http://127.0.0.1:${webPort}/api/video/control?token=${token}${badScopeQuery}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ viewId: "owned-view-A", action, reason: "spoof" }),
          }
        );
        assert.equal(stealCtrl.status, 403);
        assert.equal((await stealCtrl.json()).code, "VIEW_SCOPE_MISMATCH");
      }
    }
    const ownerReSubA = await fetch(
      `http://127.0.0.1:${webPort}/api/video/subscribe?token=${token}&scope=paseo%3Asession-A`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ viewId: "owned-view-A", supportsWebCodecs: true }),
      }
    );
    assert.equal(ownerReSubA.status, 200);

    const claimBRes = await (
      await fetch(
        `http://127.0.0.1:${webPort}/api/takeover-claim?token=${token}&scope=paseo%3Asession-B`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ requireActiveMatch: true }),
        }
      )
    ).json();
    assert.equal(claimBRes.ok, true);
    assert.equal(claimBRes.pauseDetail?.targetApp || null, null);
    await fetch(`http://127.0.0.1:${webPort}/api/settings?token=${token}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ paused: false, expectedPauseEpoch: claimBRes.pauseEpoch }),
    });

    // 3. Session B tool dispatch MUST NOT inherit global this.state.pinnedWindowId (777)
    await clientB.request("tools/call", {
      name: "get_app_state",
      arguments: { app: "com.example.beta" },
      source: "ai",
    });
    const clickB = await clientB.request("tools/call", {
      name: "click",
      arguments: { app: "com.example.beta", element_index: "1" },
      source: "ai",
    });
    assert.equal(clickB.isError, false);
    assert.notEqual(lastWinClickArgs?.windowId, 777);

    // Mismatched app inside bound Session B (beta) targeting Session A's app (alpha) -> 409 STALE_VIEW
    const frontMismatchB = await fetch(
      `http://127.0.0.1:${webPort}/api/bring-to-front?token=${token}&scope=paseo%3Asession-B`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ app: "com.example.alpha" }),
      }
    );
    assert.equal(frontMismatchB.status, 409);
    const interactMismatchB = await fetch(
      `http://127.0.0.1:${webPort}/api/interact?token=${token}&scope=paseo%3Asession-B`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ app: "com.example.alpha", kind: "press_key", key: "Return" }),
      }
    );
    assert.equal(interactMismatchB.status, 409);
    const claimMismatchB = await fetch(
      `http://127.0.0.1:${webPort}/api/takeover-claim?token=${token}&scope=paseo%3Asession-B`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ app: "com.example.alpha", requireActiveMatch: true }),
      }
    );
    assert.equal(claimMismatchB.status, 409);
    assert.equal(broker.takeoverController.paused, false);

    // 4. Invalid/duplicate/conflicting scopes return HTTP 400; invalid UDS previewScope returns RPC error
    const badHttpUrls = [
      `/api/state?token=${token}&scope=bad%2Fscope`,
      `/api/state?token=${token}&scope=default`,
      `/api/state?token=${token}&scope=`,
      `/api/state?token=${token}&scope=paseo%3Asession-A&scope=paseo%3Asession-B`,
      `/api/windows?token=${token}&scope=bad%2Fscope`,
      `/api/events?token=${token}&scope=bad%2Fscope`,
    ];
    for (const pathUrl of badHttpUrls) {
      const r = await fetch(`http://127.0.0.1:${webPort}${pathUrl}`);
      assert.equal(r.status, 400, `Expected HTTP 400 for ${pathUrl}, got ${r.status}`);
    }

    const conflictHdrRes = await fetch(
      `http://127.0.0.1:${webPort}/api/state?token=${token}&scope=paseo%3Asession-A`,
      { headers: { "X-Sidecar-Scope": "paseo:session-B" } }
    );
    assert.equal(conflictHdrRes.status, 400);

    const conflictBodyRes = await fetch(
      `http://127.0.0.1:${webPort}/api/video/subscribe?token=${token}&scope=paseo%3Asession-A`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ viewId: "v", scope: "paseo:session-B" }),
      }
    );
    assert.equal(conflictBodyRes.status, 400);

    await assert.rejects(
      () => clientA.request("sidecar/info", { previewScope: "bad/scope" }),
      /Invalid previewScope/
    );

    // 5. Session A stays pinned to alpha, while traditional unscoped host behavior works independently
    const sessionAState = await (
      await fetch(`http://127.0.0.1:${webPort}/api/state?token=${token}&scope=paseo%3Asession-A`)
    ).json();
    assert.equal(sessionAState.scopeId, "paseo:session-A");
    assert.equal(sessionAState.activeApp, "com.example.alpha");
    assert.equal(sessionAState.pinnedWindowId, 777);

    const globalState = await (
      await fetch(`http://127.0.0.1:${webPort}/api/state?token=${token}`)
    ).json();
    assert.equal(globalState.scopeId, null);
    assert.equal(globalState.activeApp, "com.example.beta");

    // 6. Evicted scope exceeding MAX_PREVIEW_SCOPES (32) fails closed even with explicit app
    const evictBindRes = await fetch(
      `http://127.0.0.1:${webPort}/api/select-app?token=${token}&scope=paseo%3Aevict-pinned`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ app: "com.example.alpha", windowId: 777 }),
      }
    );
    assert.equal(evictBindRes.status, 200);
    await new Promise((r) => setTimeout(r, 5));
    for (let i = 0; i < 35; i += 1) {
      const r = await fetch(
        `http://127.0.0.1:${webPort}/api/select-app?token=${token}&scope=paseo%3Afill-${i}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ app: "com.example.alpha", windowId: 777 }),
        }
      );
      assert.equal(r.status, 200);
    }
    const frontEvictedRes = await fetch(
      `http://127.0.0.1:${webPort}/api/bring-to-front?token=${token}&scope=paseo%3Aevict-pinned`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ app: "com.example.alpha" }),
      }
    );
    assert.equal(frontEvictedRes.status, 409);
    assert.equal((await frontEvictedRes.json()).code, "STALE_VIEW");
    const interactEvictedRes = await fetch(
      `http://127.0.0.1:${webPort}/api/interact?token=${token}&scope=paseo%3Aevict-pinned`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ app: "com.example.alpha", kind: "press_key", key: "Return" }),
      }
    );
    assert.equal(interactEvictedRes.status, 409);
    assert.equal(broker.takeoverController.paused, false);
  } finally {
    await clientA.close();
    await clientB.close();
    await broker.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("P1-1 Paseo MCP verify_state: keeps content[0].text pure JSON and places Paseo live-view hint in separate content[1]", async () => {
  const dir = makeShortTmpDir("cua-p11-paseo-");
  const sock = path.join(dir, "b.sock");
  let observeCalls = 0;
  let observeWrongApp = false;
  const target = {
    bundleId: "com.example.PaseoVerify",
    pid: process.pid,
    processToken: `${process.pid}:pv1`,
    windowId: 616,
  };
  const broker = new ComputerUseBrokerServer({
    webPort: 0,
    uiToken: "p11-paseo-tok",
    socketPath: sock,
    infoPath: null,
    launchHelperOnStart: false,
    runningAppIdentityFn: async (q) => {
      if (q === target.bundleId) {
        return { alive: true, pid: target.pid, bundleId: target.bundleId, processToken: target.processToken };
      }
      return null;
    },
    actionPeer: {
      async listTools() {
        return {
          tools: [
            { name: "list_apps" },
            { name: "get_app_state" },
            { name: "verify_state", description: "stale duplicate" },
          ],
        };
      },
      async callTool() {
        throw new Error("NativePeer must never be called by verify_state");
      },
      close() {},
    },
    axBridge: {
      enabled: true,
      async checkPermissions() {
        return { accessibility: true, screenRecording: true };
      },
      async getFocusedWindowInfo() {
        return { wid: 616, title: "Paseo App", windowIds: [616] };
      },
      async observeWindow() {
        observeCalls += 1;
        return {
          target: observeWrongApp ? { ...target, bundleId: "com.example.WrongPaseo" } : target,
          title: "Paseo App",
          source: "native_ax",
          sourceTrusted: true,
          walk_complete: true,
          elements_complete: true,
          observations_truncated: false,
          observations: [{ kind: "text", role: "AXStaticText", text: "Done" }],
          elements: [],
          incompleteReasons: [],
        };
      },
      async close() {},
    },
  });
  await broker.start();
  const mcp = startStdioMcpProcess("src/mcp-server.mjs", {
    AGY_CUA_BROKER_SOCK: sock,
    AGY_CUA_HOST: "paseo",
    AGY_CUA_PREVIEW_SCOPE: "paseo:agent-p11",
    PASEO_AGENT_ID: "agent-p11",
  });
  try {
    await mcp.call("initialize", { protocolVersion: "2025-06-18" });
    const listRes = await mcp.call("tools/list", {});
    const verifyDefs = (listRes.result?.tools || []).filter((t) => t?.name === "verify_state");
    assert.equal(verifyDefs.length, 1);
    assert.deepEqual(verifyDefs[0], VERIFY_STATE_MCP_TOOL);
    function assertNoSchemaUnions(value) {
      if (!value || typeof value !== "object") return;
      assert.equal(Object.hasOwn(value, "oneOf"), false);
      assert.equal(Object.hasOwn(value, "anyOf"), false);
      for (const child of Object.values(value)) {
        assertNoSchemaUnions(child);
      }
    }
    assertNoSchemaUnions(verifyDefs[0].inputSchema);

    // Error response never attaches Paseo live-view hint (and does not consume one-time hint)
    const invalidRes = await mcp.call("tools/call", {
      name: "verify_state",
      arguments: { predicates: [{ kind: "text", match: "equals", text: "Done", present: true }] },
    });
    assert.equal(invalidRes.result?.isError, true);
    assert.equal(invalidRes.result?.code, "INVALID_ARGS");
    assert.equal(invalidRes.result?.content?.length, 1);

    // First successful result keeps pure JSON in content[0] and Paseo live-view hint in content[1]
    const res = await mcp.call("tools/call", {
      name: "verify_state",
      arguments: {
        expected_target: target,
        predicates: [{ kind: "text", match: "equals", text: "Done", present: true }],
        timeout_ms: 0,
      },
    });
    assert.equal(res.result?.isError, false);
    assert.equal(res.result?.content?.length, 2);
    const parsed = JSON.parse(res.result.content[0].text);
    assert.equal(parsed.status, "satisfied");
    assert.deepEqual(parsed.target, target);
    assert.match(res.result.content[1].text, /http:\/\/127\.0\.0\.1:\d+\/\?token=p11-paseo-tok&scope=paseo%3Aagent-p11/);
    assert.equal(res.result.content[1].text.includes("sidecar://"), false);

    // App-only verification against wrong AX bundle returns unknown with pure JSON content[0]
    observeWrongApp = true;
    const wrongAppRes = await mcp.call("tools/call", {
      name: "verify_state",
      arguments: {
        app: target.bundleId,
        predicates: [{ kind: "text", match: "equals", text: "Done", present: true }],
        timeout_ms: 0,
      },
    });
    assert.equal(wrongAppRes.result?.isError, false);
    const wrongParsed = JSON.parse(wrongAppRes.result.content[0].text);
    assert.equal(wrongParsed.status, "unknown");
    assert.equal(wrongParsed.target, undefined);
    assert.equal(wrongParsed.checks[0].reason, "window_mismatch");
    observeWrongApp = false;

    const unprovRes = await mcp.call("tools/call", {
      name: "verify_state",
      arguments: {
        app: "UnprovablePaseoApp",
        expected_target: target,
        predicates: [{ kind: "text", match: "equals", text: "Done", present: true }],
        timeout_ms: 0,
      },
    });
    assert.equal(unprovRes.result?.isError, false);
    const unprovParsed = JSON.parse(unprovRes.result.content[0].text);
    assert.equal(unprovParsed.status, "unknown");
    assert.equal(unprovParsed.samples, 0);
    assert.equal(unprovParsed.target, undefined);
    assert.equal(unprovParsed.checks[0].reason, "observation_unavailable");
    assert.equal(observeCalls, 2);
  } finally {
    await mcp.close();
    await broker.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("P1-3 end-to-end: runDoctor over real UDS detects symlink OK, post-start disk drift, legacy -32601, and never leaks uiToken", async () => {
  const dir = makeShortTmpDir("cua-p13-e2e-");
  const rtDir = path.join(dir, "runtime");
  const linkRtDir = path.join(dir, "runtime-link");
  const sock = path.join(dir, "b.sock");
  const legacySock = path.join(dir, "legacy.sock");
  const secretToken = "P13_E2E_UI_TOKEN_99999";

  mkdirSync(path.join(rtDir, "src", "ui"), { recursive: true });
  mkdirSync(path.join(rtDir, "native-runtime", "CUADesktopHelper.app", "Contents", "MacOS"), {
    recursive: true,
  });
  writeFileSync(path.join(rtDir, "package.json"), JSON.stringify({ name: "rt", version: "1.1.6" }));
  for (const rel of RUNTIME_FINGERPRINT_FILES) {
    writeFileSync(path.join(rtDir, rel), `// ${rel} baseline\n`);
  }
  const helperApp = path.join(rtDir, "native-runtime", "CUADesktopHelper.app");
  writeFileSync(path.join(helperApp, "Contents", "MacOS", "CUADesktopHelper"), "#!/bin/sh\nexit 0\n", {
    mode: 0o755,
  });
  symlinkSync(rtDir, linkRtDir);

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
    uiToken: secretToken,
    socketPath: sock,
    infoPath: null,
    runtimeDir: rtDir,
    actionPeer: fakePeer,
    streamPeer: fakePeer,
    axBridge: fakeAx,
    desktopHelperClient: {
      appPath: helperApp,
      available: true,
      getDiagnostics() {
        return { available: true, appPath: helperApp, pid: process.pid, capabilities: {} };
      },
      async setTakeoverTargets() {
        return true;
      },
      async resetTakeoverLatch() {
        return true;
      },
      async close() {},
    },
    launchHelperOnStart: false,
  });
  const legacyBroker = createFakeUdsBroker(legacySock, (msg) => ({
    error: { code: -32601, message: `Unknown broker method: ${msg.method}` },
  }));

  const validSign = async () => ({
    valid: true,
    adhoc: false,
    signingMode: "local_cert",
    authorities: ["Codex CUA Local Code Signing"],
  });

  try {
    await broker.start();
    await legacyBroker.start();

    // 1. Live UDS sidecar/info with symlinked repo/install dir -> OK, no uiToken leaked
    const logsOk = [];
    const okRes = await runDoctor({
      platform: "darwin",
      repoRoot: linkRtDir,
      installDir: linkRtDir,
      socketPath: sock,
      inspectCodesignFn: validSign,
      log: (line) => logsOk.push(String(line)),
    });
    assert.equal(okRes.status, "OK");
    assert.equal(okRes.broker.online, true);
    assert.equal(okRes.broker.pid, process.pid);
    assert.equal(okRes.broker.helperConnected, true);
    assert.equal(logsOk.join("\n").includes(secretToken), false);
    assert.equal(JSON.stringify(okRes).includes(secretToken), false);

    // 2. Replace core file after startup -> real UDS doctor detects BROKER_RESTART_REQUIRED
    writeFileSync(path.join(rtDir, "src", "act-executor.mjs"), "// updated on disk\n");
    const staleRes = await runDoctor({
      platform: "darwin",
      repoRoot: rtDir,
      installDir: rtDir,
      socketPath: sock,
      inspectCodesignFn: validSign,
      log: () => {},
    });
    assert.equal(staleRes.status, "BROKER_RESTART_REQUIRED");
    assert.equal(JSON.stringify(staleRes).includes(secretToken), false);

    // 3. Old UDS broker returning -32601 on sidecar/info -> LEGACY_BROKER
    const legacyRes = await runDoctor({
      platform: "darwin",
      repoRoot: rtDir,
      installDir: rtDir,
      socketPath: legacySock,
      inspectCodesignFn: validSign,
      log: () => {},
    });
    assert.equal(legacyRes.status, "LEGACY_BROKER");
  } finally {
    await legacyBroker.close();
    await broker.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Scoped same-app agents preserve per-scope proven window identity and reject cross-window or ambiguous JPEG frames", async () => {
  const dir = makeShortTmpDir("cua-same-app-scope-");
  const sock = path.join(dir, "b.sock");
  const imgA = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=",
    "base64"
  ).toString("base64");
  const imgB = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAQAAAD416hVAAAADElEQVR42mNk+M8AAwAI/AL+X4YEAAAAAElFTkSuQmCC",
    "base64"
  ).toString("base64");
  let nextToolWid = 101;
  let nextStreamWid = 202;
  const multiWindows = [
    { pid: 9100, windowId: 101, layer: 0, title: "Doc A", alpha: 1, onScreen: true, boundsPt: { x: 0, y: 0, width: 800, height: 600 } },
    { pid: 9100, windowId: 202, layer: 0, title: "Doc B", alpha: 1, onScreen: true, boundsPt: { x: 820, y: 0, width: 800, height: 600 } },
  ];
  const makeStateResp = (wid, title, imgB64) => ({
    isError: false,
    content: [
      {
        type: "text",
        text: `App=com.example.shared (pid 9100)\nWindow: "${title}", App: SharedApp.\n\t1 button Ok`,
      },
      { type: "image", mimeType: "image/png", data: imgB64 },
    ],
  });
  const broker = new ComputerUseBrokerServer({
    webPort: 0,
    uiToken: "same-app-tok",
    socketPath: sock,
    infoPath: null,
    launchHelperOnStart: false,
    permissionsFn: async () => ({ platform: "darwin", accessibility: true, screenRecording: true }),
    runningAppIdentityFn: async (q) =>
      q === "com.example.shared"
        ? { alive: true, pid: 9100, bundleId: "com.example.shared", processToken: "9100:t1" }
        : null,
    axBridge: {
      enabled: false,
      setSyntheticEventTag() {},
      async close() {},
    },
    actionPeer: {
      async listTools() {
        return { tools: [{ name: "list_apps" }, { name: "get_app_state" }] };
      },
      async callTool(name) {
        if (name === "list_apps") {
          return {
            isError: false,
            content: [{ type: "text", text: "SharedApp (com.example.shared) [running, pid=9100]\n" }],
          };
        }
        if (name === "get_app_state") {
          return nextToolWid === 101
            ? makeStateResp(101, "Doc A", imgA)
            : makeStateResp(202, "Doc B", imgB);
        }
        return { isError: false, content: [{ type: "text", text: "ok" }] };
      },
      close() {},
    },
    streamPeer: {
      async listTools() {
        return { tools: [{ name: "get_app_state" }] };
      },
      async callTool(name) {
        if (name === "get_app_state") {
          if (nextStreamWid === 0) {
            return {
              isError: false,
              content: [
                { type: "text", text: `App=com.example.shared (pid 9100)\nWindow: "Unattributed", App: SharedApp.\n` },
                { type: "image", mimeType: "image/png", data: imgB },
              ],
            };
          }
          return makeStateResp(nextStreamWid, nextStreamWid === 101 ? "Doc A" : "Doc B", nextStreamWid === 101 ? imgA : imgB);
        }
        return { isError: false, content: [{ type: "text", text: "ok" }] };
      },
      close() {},
    },
    desktopHelperClient: {
      available: true,
      getDiagnostics: () => ({ available: true, videoAvailable: false, capabilities: {} }),
      listWindows: async () => multiWindows,
      captureWindowJpeg: async () => null,
      setTakeoverTargets: async () => {},
      async close() {},
    },
  });
  await broker.start();
  const webPort = broker.webAdapter.webPort;
  const token = broker.uiToken;
  try {
    // Seed registry screenshot provenance as proven for each agent's own call
    const origEvalProof = broker.registry.evaluateActionScreenshotProof.bind(broker.registry);
    broker.registry.evaluateActionScreenshotProof = (meta, opts) => ({
      ...origEvalProof(meta, opts),
      proven: true,
      sameWindowProven: true,
      singleWindowProven: false,
      windowCount: 2,
    });
    const origRecord = broker.registry.recordMeta.bind(broker.registry);
    let markWindowProven = true;
    broker.registry.recordMeta = (key, data, opts) =>
      origRecord(
        key,
        {
          ...data,
          ...(markWindowProven ? { windowId: nextToolWid } : { windowId: null }),
          windowBounds: { x: 0, y: 0, width: 800, height: 600 },
        },
        opts
      );

    // Agent A observes window 101, then Agent B observes window 202 (shared registry now points to 202)
    nextToolWid = 101;
    await broker.executeToolCall(
      "get_app_state",
      { app: "com.example.shared", include_screenshot: true },
      { source: "ai", previewScope: "paseo:agent-A" }
    );
    nextToolWid = 202;
    await broker.executeToolCall(
      "get_app_state",
      { app: "com.example.shared", include_screenshot: true },
      { source: "ai", previewScope: "paseo:agent-B" }
    );

    const stateA1 = await (
      await fetch(`http://127.0.0.1:${webPort}/api/state?token=${token}&scope=paseo%3Aagent-A`)
    ).json();
    const stateB1 = await (
      await fetch(`http://127.0.0.1:${webPort}/api/state?token=${token}&scope=paseo%3Aagent-B`)
    ).json();
    assert.equal(stateA1.windowId, 101);
    assert.equal(stateB1.windowId, 202);
    const frameSeqABefore = stateA1.frameSeq;

    // Refresh Scope A geometry via /api/windows -> MUST keep window 101 even though shared registry holds 202
    const winResA = await (
      await fetch(`http://127.0.0.1:${webPort}/api/windows?token=${token}&scope=paseo%3Aagent-A`)
    ).json();
    assert.equal(winResA.ok, true);

    const stateA2 = await (
      await fetch(`http://127.0.0.1:${webPort}/api/state?token=${token}&scope=paseo%3Aagent-A`)
    ).json();
    assert.equal(stateA2.windowId, 101, "Scoped refresh must prefer scope A's proven window 101 over shared registry window 202");
    assert.equal(stateA2.frameSeq, frameSeqABefore);

    // If Scope A's window 101 disappears and only window 202 remains, selectTargetWindow MUST NOT bind Scope A to 202
    const selMissing101 = broker.previewStreamManager.selectTargetWindow({
      pid: 9100,
      meta: { windowId: 202 },
      preferredWindowId: 101,
      ignoreMetaWindowId: true,
      windows: [multiWindows[1]],
    });
    assert.equal(selMissing101.notFound, true);
    assert.equal(selMissing101.selected, null);

    // Ambiguous unattributed frame for a brand-new Scope C on the multi-window app must NOT be published
    markWindowProven = false;
    nextToolWid = 202;
    await broker.executeToolCall(
      "get_app_state",
      { app: "com.example.shared", include_screenshot: true },
      { source: "ai", previewScope: "paseo:agent-C" }
    );
    const stateC = await (
      await fetch(`http://127.0.0.1:${webPort}/api/state?token=${token}&scope=paseo%3Aagent-C`)
    ).json();
    assert.equal(stateC.hasFrame, false, "Ambiguous multi-window frame must be refused in scoped preview");
    assert.equal(stateC.windowId, null, "Unproven multi-window scoped session must not bind to another window");
  } finally {
    await broker.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("R2-012 global and scoped history drop legacy text labels before SSE", async () => {
  const { SidecarWebAdapter, recordPreviewAction } = await import("../src/sidecar-web-adapter.mjs");
  const history = () => ({ actionSeq: 0, recentActions: [], headlessStats: {} });
  const scoped = history();
  const adapter = new SidecarWebAdapter({ state: history(), getScopedState: () => scoped });
  const sent = [];
  adapter.broadcastSse = (_name, event) => sent.push(event);
  adapter.broadcastState = () => {};
  for (const [type, label] of [
    ["key", "输入「PRIVATE_SAMPLE」"], ["select_text", "选中文本「PRIVATE_SAMPLE」"],
    ["type_text", "PRIVATE_SAMPLE"], ["key", "输入（5 字符）"], ["key", "按键 ctrl+c"],
  ]) {
    const event = { type, label };
    adapter.pushActionEvent(event);
    sent.push(recordPreviewAction(scoped, event));
    for (const data of [sent, adapter.publicState(), adapter.publicState("paseo:test")]) {
      assert.equal(JSON.stringify(data).includes("PRIVATE_SAMPLE"), false);
    }
  }
  for (const state of [scoped, adapter.publicState()]) {
    assert.equal(state.recentActions.length, 5);
    assert.equal(state.recentActions[1].label, "输入（5 字符）");
    assert.equal(state.lastAction.label, "按键 ctrl+c");
  }
});
