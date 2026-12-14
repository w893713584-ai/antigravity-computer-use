import assert from "node:assert/strict";
import test from "node:test";
import crypto from "node:crypto";
import http from "node:http";
import net from "node:net";
import { EventEmitter } from "node:events";
import { DesktopHelperClient } from "../src/desktop-helper-client.mjs";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import vm from "node:vm";
import { ComputerUseBrokerServer } from "../src/broker-sidecar.mjs";
import {
  DESKTOP_HELPER_BIN_PATH,
  PREVIEW_VIDEO_JS_PATH,
  UI_HTML_PATH,
  VIDEO_PACKET_TYPE,
} from "../src/constants.mjs";
import { runDesktopHelperEncoderSelfTest } from "../src/native-distribution.mjs";
import { PreviewStreamManager } from "../src/preview-stream.mjs";
import {
  VideoPacketStreamDecoder,
  VideoWebSocketHub,
  decodeVideoPacketHeader,
  encodeVideoPacket,
  parseAndNormalizeAvccAu,
  parseAvcDecoderConfig,
} from "../src/video-websocket.mjs";

function buildSampleAvcC() {
  const sps = Buffer.from([0x67, 0x42, 0xc0, 0x1f, 0xda, 0x01, 0x40, 0x16, 0xec, 0x04, 0x40]);
  const pps = Buffer.from([0x68, 0xce, 0x3c, 0x80]);
  const out = Buffer.alloc(11 + sps.length + pps.length);
  let p = 0;
  out[p++] = 1; // configurationVersion
  out[p++] = sps[1]; // 0x42 Baseline
  out[p++] = sps[2]; // 0xc0 Constrained
  out[p++] = sps[3]; // 0x1f Level 3.1
  out[p++] = 0xff; // lengthSizeMinusOne=3 (4 bytes)
  out[p++] = 0xe1; // 1 SPS
  out.writeUInt16BE(sps.length, p);
  p += 2;
  sps.copy(out, p);
  p += sps.length;
  out[p++] = 1; // 1 PPS
  out.writeUInt16BE(pps.length, p);
  p += 2;
  pps.copy(out, p);
  return { avcC: out, sps, pps };
}

function makeWsMaskedControlFrame(opcode, payload = Buffer.alloc(0)) {
  const mask = Buffer.from([0x12, 0x34, 0x56, 0x78]);
  const out = Buffer.alloc(6 + payload.length);
  out[0] = 0x80 | (opcode & 0x0f);
  out[1] = 0x80 | (payload.length & 0x7f);
  mask.copy(out, 2);
  for (let i = 0; i < payload.length; i += 1) {
    out[6 + i] = payload[i] ^ mask[i & 3];
  }
  return out;
}

class WsTestClient {
  constructor(port, wsPath, { host, origin, protocol = "cua.h264.v1", headers = {} } = {}) {
    this.port = port;
    this.wsPath = wsPath;
    this.host = host || `127.0.0.1:${port}`;
    this.origin = origin !== undefined ? origin : `http://127.0.0.1:${port}`;
    this.protocol = protocol;
    this.extraHeaders = headers;
    this.socket = null;
    this.buf = Buffer.alloc(0);
    this.frames = [];
    this.closed = false;
  }

  connect() {
    return new Promise((resolve, reject) => {
      const key = crypto.randomBytes(16).toString("base64");
      const reqLines = [
        `GET ${this.wsPath} HTTP/1.1`,
        `Host: ${this.host}`,
        ...(this.origin ? [`Origin: ${this.origin}`] : []),
        "Upgrade: websocket",
        "Connection: Upgrade",
        "Sec-WebSocket-Version: 13",
        `Sec-WebSocket-Key: ${key}`,
        ...(this.protocol ? [`Sec-WebSocket-Protocol: ${this.protocol}`] : []),
        ...Object.entries(this.extraHeaders).map(([k, v]) => `${k}: ${v}`),
        "\r\n",
      ];
      const sock = net.connect(this.port, "127.0.0.1", () => {
        sock.write(reqLines.join("\r\n"));
      });
      this.socket = sock;
      let upgraded = false;
      sock.on("data", (chunk) => {
        this.buf = Buffer.concat([this.buf, chunk]);
        if (!upgraded) {
          const idx = this.buf.indexOf("\r\n\r\n");
          if (idx < 0) return;
          const hdrText = this.buf.subarray(0, idx).toString("utf8");
          this.buf = this.buf.subarray(idx + 4);
          if (!hdrText.startsWith("HTTP/1.1 101")) {
            sock.destroy();
            resolve({ statusLine: hdrText.split("\r\n")[0], upgraded: false });
            return;
          }
          upgraded = true;
          this.#drainFrames();
          resolve({ statusLine: hdrText.split("\r\n")[0], upgraded: true, headers: hdrText });
        } else {
          this.#drainFrames();
        }
      });
      sock.on("close", () => {
        this.closed = true;
      });
      sock.on("error", reject);
    });
  }

  #drainFrames() {
    while (this.buf.length >= 2) {
      const b0 = this.buf[0];
      const b1 = this.buf[1];
      const opcode = b0 & 0x0f;
      let len = b1 & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (this.buf.length < 4) return;
        len = this.buf.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (this.buf.length < 10) return;
        len = Number(this.buf.readBigUInt64BE(2));
        offset = 10;
      }
      if (this.buf.length < offset + len) return;
      const payload = Buffer.from(this.buf.subarray(offset, offset + len));
      this.buf = this.buf.subarray(offset + len);
      this.frames.push({ opcode, payload });
    }
  }

  close() {
    try {
      this.socket?.destroy();
    } catch {}
  }
}

test("CUV1 40-byte wire codec, avcC profile/level extraction, AVCC NAL normalization, and UDS stream chunking", () => {
  const { avcC } = buildSampleAvcC();
  const parsedCfg = parseAvcDecoderConfig(avcC);
  assert.equal(parsedCfg.ok, true);
  assert.equal(parsedCfg.codec, "avc1.42c01f");
  assert.equal(parsedCfg.nalLengthSize, 4);

  // 2-byte length AVCC AU containing AUD (9) + real IDR (5) -> normalized to 4-byte length + containsIdrNal=true
  const aud = Buffer.from([0x09, 0xf0]);
  const idr = Buffer.from([0x65, 0x88, 0x84, 0x21]);
  const twoByteAu = Buffer.alloc(2 + aud.length + 2 + idr.length);
  twoByteAu.writeUInt16BE(aud.length, 0);
  aud.copy(twoByteAu, 2);
  twoByteAu.writeUInt16BE(idr.length, 2 + aud.length);
  idr.copy(twoByteAu, 4 + aud.length);

  const normAu = parseAndNormalizeAvccAu(twoByteAu, { nalLengthSize: 2 });
  assert.equal(normAu.ok, true);
  assert.equal(normAu.containsIdrNal, true);
  assert.deepEqual(normAu.nalTypes, [9, 5]);
  assert.equal(normAu.data.readUInt32BE(0), aud.length);

  // Non-IDR AU check
  const slice = Buffer.from([0x41, 0x9a, 0x11]);
  const nonIdrAu = Buffer.concat([Buffer.from([0, 0, 0, slice.length]), slice]);
  assert.equal(parseAndNormalizeAvccAu(nonIdrAu).containsIdrNal, false);

  // Encode & verify golden 40-byte big-endian header
  const cfgPayload = Buffer.from(JSON.stringify({ codec: parsedCfg.codec, avcC: avcC.toString("base64") }));
  const cfgPkt = encodeVideoPacket({
    type: VIDEO_PACKET_TYPE.CONFIG,
    streamId: 7,
    generation: 2,
    ptsUs: 123456n,
    payload: cfgPayload,
  });
  assert.equal(cfgPkt.subarray(0, 4).toString("ascii"), "CUV1");
  assert.equal(cfgPkt.readUInt16BE(6), 40);
  assert.equal(cfgPkt.readUInt32BE(8), 7);
  assert.equal(cfgPkt.readUInt32BE(12), 2);
  assert.equal(cfgPkt.readUInt32BE(16), 0);
  assert.equal(cfgPkt.readUInt32BE(20), cfgPayload.length);
  assert.equal(cfgPkt.readBigUInt64BE(24), 123456n);

  const auPkt = encodeVideoPacket({
    type: VIDEO_PACKET_TYPE.ACCESS_UNIT,
    flags: 1,
    streamId: 7,
    generation: 2,
    seq: 1,
    ptsUs: 140000n,
    durationUs: 50000,
    payload: normAu.data,
  });

  // Feed byte-by-byte / uneven splits into VideoPacketStreamDecoder
  const received = [];
  const errors = [];
  const dec = new VideoPacketStreamDecoder({
    onPacket: (p) => received.push(p),
    onError: (e) => errors.push(e),
  });
  const combined = Buffer.concat([cfgPkt, auPkt]);
  dec.push(combined.subarray(0, 17));
  dec.push(combined.subarray(17, 45));
  dec.push(combined.subarray(45));
  assert.equal(errors.length, 0);
  assert.equal(received.length, 2);
  assert.equal(received[0].type, VIDEO_PACKET_TYPE.CONFIG);
  assert.equal(received[1].isIdr, true);
  assert.equal(received[1].seq, 1);

  // Reject malformed header magic or oversized length
  assert.equal(decodeVideoPacketHeader(Buffer.from("BAD1" + "\0".repeat(36))).ok, false);
  const badLenPkt = Buffer.from(cfgPkt.subarray(0, 40));
  badLenPkt.writeUInt32BE(99999999, 20);
  assert.equal(decodeVideoPacketHeader(badLenPkt).ok, false);
});

test("VideoWebSocketHub enforces Host/Origin/single-use-ticket/control-only RFC6455 and isolates slow consumers while keeping control fast", async () => {
  const { avcC } = buildSampleAvcC();
  let streamSeq = 1;
  let startedStreams = [];
  let stoppedStreams = [];
  let keyframeRequests = [];
  let helperTakeoverTargetsCalls = 0;

  const fakeHelper = {
    available: true,
    videoAvailable: true,
    getDiagnostics: () => ({
      available: true,
      videoAvailable: true,
      capabilities: { screenRecordingPreflight: true, inputMonitoringPreflight: true },
    }),
    async startStream(params) {
      const id = streamSeq++;
      startedStreams.push({ id, ...params });
      return { streamId: id };
    },
    async stopStream(id) {
      stoppedStreams.push(id);
      return true;
    },
    async requestKeyframe(id) {
      keyframeRequests.push(id);
      return true;
    },
    async captureWindowJpeg() {
      return null;
    },
    async setTakeoverTargets() {
      helperTakeoverTargetsCalls += 1;
      return true;
    },
  };

  let port = 0;
  let manager;
  const wsHub = new VideoWebSocketHub({
    brokerBootId: "boot-ws",
    getPort: () => port,
    onSubscriberConnected: (sub) => manager?.onWsSubscriberConnected(sub),
    onSubscriberClosed: (sub, reason) => manager?.onWsSubscriberClosed(sub, reason),
    onSubscriberNeedIdr: (sub) => manager?.onWsSubscriberNeedIdr(sub),
    backpressureMaxAgeMs: 90,
  });

  manager = new PreviewStreamManager({
    brokerBootId: "boot-ws",
    desktopHelperClient: fakeHelper,
    wsHub,
    warmHoldMs: 80,
    firstFrameTimeoutMs: 500,
    idrRecoveryTimeoutMs: 120,
  });

  const server = http.createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });
  wsHub.attach(server);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  port = server.address().port;

  try {
    const geom1 = manager.syncActiveGeometry({
      pid: 1001,
      processToken: "1001:10.0",
      windowId: 10,
      windowBoundsPt: { x: 0, y: 0, width: 1000, height: 600 },
      jxaTrusted: true,
    });
    assert.equal(manager.needsJpegPolling(geom1.targetKey), true);

    // 1. Subscribe fast viewer v1 -> JPEG polling stays TRUE until `rendered` arrives!
    const sub1 = await manager.subscribe({ viewId: "v1", targetKey: geom1.targetKey });
    assert.equal(sub1.mode, "probe");
    assert.equal(manager.needsJpegPolling(geom1.targetKey), true);

    // Wrong Origin rejected
    const badOriginClient = new WsTestClient(port, sub1.wsPath, { origin: "http://evil.example:9999" });
    const badOriginRes = await badOriginClient.connect();
    assert.equal(badOriginRes.upgraded, false);

    // Expired/consumed single-use ticket -> retry same wsPath after consumption fails (since badOrigin already consumed ticket, re-subscribe)
    const sub1b = await manager.subscribe({ viewId: "v1", targetKey: geom1.targetKey });
    const ws1 = new WsTestClient(port, sub1b.wsPath);
    const up1 = await ws1.connect();
    assert.equal(up1.upgraded, true);

    // Reusing same ticket fails
    const replayClient = new WsTestClient(port, sub1b.wsPath);
    const replayRes = await replayClient.connect();
    assert.equal(replayRes.upgraded, false);

    // Push CONFIG generation 1 -> client gets CONFIG
    const cfgPayload = Buffer.from(
      JSON.stringify({
        codec: "avc1.42c01f",
        avcC: avcC.toString("base64"),
        codedWidth: 960,
        codedHeight: 576,
        displayWidth: 960,
        displayHeight: 576,
        targetKey: geom1.targetKey,
        geometryRev: geom1.geometryRev,
        contentRectPt: { x: 0, y: 0, width: 1000, height: 600 },
      })
    );
    manager.handleVideoPacket({
      type: VIDEO_PACKET_TYPE.CONFIG,
      flags: 0,
      streamId: sub1b.streamId,
      generation: 1,
      seq: 0,
      ptsUs: 100n,
      durationUs: 0,
      payload: cfgPayload,
      rawPacket: encodeVideoPacket({
        type: VIDEO_PACKET_TYPE.CONFIG,
        streamId: sub1b.streamId,
        generation: 1,
        ptsUs: 100n,
        payload: cfgPayload,
      }),
    });

    // Delta AU sent BEFORE decode_ready must NOT reach client
    const deltaPayload = Buffer.from([0, 0, 0, 3, 0x41, 0x9a, 0x01]);
    manager.handleVideoPacket({
      type: VIDEO_PACKET_TYPE.ACCESS_UNIT,
      flags: 0,
      isIdr: false,
      streamId: sub1b.streamId,
      generation: 1,
      seq: 1,
      ptsUs: 150n,
      durationUs: 50,
      payload: deltaPayload,
      rawPacket: encodeVideoPacket({
        type: VIDEO_PACKET_TYPE.ACCESS_UNIT,
        flags: 0,
        streamId: sub1b.streamId,
        generation: 1,
        seq: 1,
        ptsUs: 150n,
        durationUs: 50,
        payload: deltaPayload,
      }),
    });
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(ws1.frames.filter((f) => f.opcode === 2).length, 1, "Only CONFIG should be delivered before decode_ready");

    // Client sends masked ping -> hub replies pong; decode_ready + IDR + rendered -> JPEG polling turns OFF
    ws1.socket.write(makeWsMaskedControlFrame(0x9, Buffer.from("hi")));
    await manager.handleControl({ viewId: "v1", action: "decode_ready", streamId: sub1b.streamId, subscriptionId: sub1b.subscriptionId, generation: 1 });
    assert.equal(keyframeRequests.length >= 1, true);

    const idrPayload = Buffer.from([0, 0, 0, 4, 0x65, 0x88, 0x84, 0x21]);
    manager.handleVideoPacket({
      type: VIDEO_PACKET_TYPE.ACCESS_UNIT,
      flags: 1,
      isIdr: true,
      streamId: sub1b.streamId,
      generation: 1,
      seq: 2,
      ptsUs: 200n,
      durationUs: 50,
      payload: idrPayload,
      rawPacket: encodeVideoPacket({
        type: VIDEO_PACKET_TYPE.ACCESS_UNIT,
        flags: 1,
        streamId: sub1b.streamId,
        generation: 1,
        seq: 2,
        ptsUs: 200n,
        durationUs: 50,
        payload: idrPayload,
      }),
    });
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(ws1.frames.some((f) => f.opcode === 0xa && f.payload.toString() === "hi"), true);
    assert.equal(ws1.frames.filter((f) => f.opcode === 2).length, 2, "IDR must arrive after decode_ready");
    assert.equal(manager.needsJpegPolling(geom1.targetKey), true, "JPEG polling MUST remain active until rendered");

    await manager.handleControl({ viewId: "v1", action: "rendered", streamId: sub1b.streamId, subscriptionId: sub1b.subscriptionId, generation: 1, seq: 2 });
    assert.equal(manager.needsJpegPolling(geom1.targetKey), false, "JPEG polling pauses only after rendered");

    // Stale generation AU rejected by hub
    manager.handleVideoPacket({
      type: VIDEO_PACKET_TYPE.ACCESS_UNIT,
      flags: 1,
      isIdr: true,
      streamId: sub1b.streamId,
      generation: 0,
      seq: 1,
      ptsUs: 50n,
      durationUs: 50,
      payload: idrPayload,
      rawPacket: encodeVideoPacket({
        type: VIDEO_PACKET_TYPE.ACCESS_UNIT,
        flags: 1,
        streamId: sub1b.streamId,
        generation: 0,
        seq: 1,
        ptsUs: 50n,
        durationUs: 50,
        payload: idrPayload,
      }),
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(ws1.frames.filter((f) => f.opcode === 2).length, 2);

    // 2. Slow subscriber backpressure isolation vs fast subscriber + control
    const subSlow = await manager.subscribe({ viewId: "vSlow", targetKey: geom1.targetKey });
    const wsSlow = new WsTestClient(port, subSlow.wsPath);
    await wsSlow.connect();
    await manager.handleControl({ viewId: "vSlow", action: "decode_ready", streamId: subSlow.streamId, subscriptionId: subSlow.subscriptionId, generation: 1 });
    // Deliver an IDR first so vSlow exits awaitIdr, then transition it to rendered
    manager.handleVideoPacket({
      type: VIDEO_PACKET_TYPE.ACCESS_UNIT,
      flags: 1,
      isIdr: true,
      streamId: sub1b.streamId,
      generation: 1,
      seq: 3,
      ptsUs: 250n,
      durationUs: 50,
      payload: idrPayload,
      rawPacket: encodeVideoPacket({
        type: VIDEO_PACKET_TYPE.ACCESS_UNIT,
        flags: 1,
        streamId: sub1b.streamId,
        generation: 1,
        seq: 3,
        ptsUs: 250n,
        durationUs: 50,
        payload: idrPayload,
      }),
    });
    await new Promise((r) => setTimeout(r, 20));
    await manager.handleControl({ viewId: "vSlow", action: "rendered", streamId: subSlow.streamId, subscriptionId: subSlow.subscriptionId, generation: 1, seq: 3 });

    // Force slow backpressure on vSlow's internal subscriber object while pushing AU seq=4
    const slowSubObj = wsHub.getSubscribersForTarget(geom1.targetKey).find((s) => s.viewId === "vSlow");
    slowSubObj.writeInFlight = true;
    const okTakeover = await fakeHelper.setTakeoverTargets([{ pid: 1001 }]);
    assert.equal(okTakeover, true);
    assert.equal(helperTakeoverTargetsCalls, 1);

    const ws1BinaryBefore = ws1.frames.filter((f) => f.opcode === 2).length;
    // Push AU while vSlow is stalled -> wait >90ms backpressure timeout -> only vSlow disconnects while v1 receives AU
    manager.handleVideoPacket({
      type: VIDEO_PACKET_TYPE.ACCESS_UNIT,
      flags: 0,
      isIdr: false,
      streamId: sub1b.streamId,
      generation: 1,
      seq: 4,
      ptsUs: 300n,
      durationUs: 50,
      payload: deltaPayload,
      rawPacket: encodeVideoPacket({
        type: VIDEO_PACKET_TYPE.ACCESS_UNIT,
        flags: 0,
        streamId: sub1b.streamId,
        generation: 1,
        seq: 4,
        ptsUs: 300n,
        durationUs: 50,
        payload: deltaPayload,
      }),
    });
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(wsSlow.closed, true, "Slow subscriber must disconnect after backpressure limit");
    assert.equal(ws1.closed, false, "Fast subscriber must remain connected");
    assert.equal(ws1.frames.filter((f) => f.opcode === 2).length, ws1BinaryBefore + 1, "Fast subscriber must still receive AU");
    assert.equal(manager.needsJpegPolling(geom1.targetKey), true, "Slow viewer fallback restores JPEG polling");

    // Inbound masked text frame on v1 violates control-only RFC 6455 rule and closes socket
    ws1.socket.write(makeWsMaskedControlFrame(0x1, Buffer.from("illegal")));
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(ws1.closed, true);

    // 3. Stream pause / blank without JPEG fallback transitions to streamPaused + readOnly
    await manager.handleHelperStreamStatus({ streamId: sub1b.streamId, targetKey: geom1.targetKey, state: "suspended", reason: "window_minimized" });
    assert.equal(manager.getActiveGeometry().readOnly, true);
    assert.equal(manager.getViewTransportSummary(geom1.targetKey).streamPaused, true);

    // Warm hold stop after unsubscribe
    await manager.unsubscribeView("v1");
    await manager.unsubscribeView("vSlow");
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(stoppedStreams.includes(sub1b.streamId), true);

    // 4. Max 2 active targets, idle warm-hold reclaim, 3rd live target degrades gracefully, AGY_CUA_VIDEO=jpeg rollback, and blank->same-WID JPEG fallback
    let jpegFallbackCaptured = false;
    fakeHelper.captureWindowJpeg = async ({ pid, windowId }) => {
      jpegFallbackCaptured = true;
      return {
        data: Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x01, 0x00, 0x02, 0x00, 0x03, 0xff, 0xd9]).toString("base64"),
        mimeType: "image/jpeg",
        width: 512,
        height: 256,
        pid,
        windowId,
      };
    };
    let onFallbackCalled = 0;
    const manager2 = new PreviewStreamManager({
      brokerBootId: "boot-cap",
      desktopHelperClient: fakeHelper,
      wsHub,
      warmHoldMs: 500,
      firstFrameTimeoutMs: 500,
      onFallbackJpegFrame: () => {
        onFallbackCalled += 1;
      },
    });
    const gA = manager2.syncActiveGeometry({ pid: 201, windowId: 1, windowBoundsPt: { x: 0, y: 0, width: 800, height: 600 }, jxaTrusted: true });
    const gB = manager2.syncActiveGeometry({ pid: 202, windowId: 2, windowBoundsPt: { x: 0, y: 0, width: 800, height: 600 }, jxaTrusted: true });
    const gC = manager2.syncActiveGeometry({ pid: 203, windowId: 3, windowBoundsPt: { x: 0, y: 0, width: 800, height: 600 }, jxaTrusted: true });
    const sA = await manager2.subscribe({ viewId: "va", targetKey: gA.targetKey });
    const sB = await manager2.subscribe({ viewId: "vb", targetKey: gB.targetKey });
    assert.equal(sA.mode, "probe");
    assert.equal(sB.mode, "probe");
    const sC = await manager2.subscribe({ viewId: "vc", targetKey: gC.targetKey });
    assert.equal(sC.mode, "jpeg");
    assert.equal(sC.reason, "max_streams_reached");

    // Unsubscribe vb (leaves gB in warm hold) -> subscribing vc now reclaims warm-hold slot gB cleanly!
    await manager2.unsubscribeView("vb");
    const sC2 = await manager2.subscribe({ viewId: "vc", targetKey: gC.targetKey });
    assert.equal(sC2.mode, "probe");

    // Blank status tries same-WID JPEG capture cleanly
    await manager2.handleHelperStreamStatus({ streamId: sA.streamId, targetKey: gA.targetKey, state: "blank", reason: "sc_frame_blank" });
    assert.equal(jpegFallbackCaptured, true);
    assert.equal(onFallbackCalled, 1);

    // Rollback mode forces jpeg
    const managerRollback = new PreviewStreamManager({
      brokerBootId: "boot-rb",
      videoMode: "jpeg",
      desktopHelperClient: fakeHelper,
      wsHub,
    });
    const gRb = managerRollback.syncActiveGeometry({ pid: 204, windowId: 4, windowBoundsPt: { x: 0, y: 0, width: 800, height: 600 }, jxaTrusted: true });
    const sRb = await managerRollback.subscribe({ viewId: "vrb", targetKey: gRb.targetKey });
    assert.equal(sRb.mode, "jpeg");
    assert.equal(sRb.reason, "video_rollback_jpeg");
    await managerRollback.closeAll();
    await manager2.closeAll();
  } finally {
    await manager.closeAll();
    wsHub.closeAll();
    await new Promise((r) => server.close(r));
  }
});

test("UI preview-video.js and index.html are XSS-safe (.innerHTML free) and parse cleanly", () => {
  const html = readFileSync(UI_HTML_PATH, "utf8");
  const videoJs = readFileSync(PREVIEW_VIDEO_JS_PATH, "utf8");
  assert.equal(/\.innerHTML\s*=/u.test(html), false, "index.html must not contain .innerHTML =");
  assert.equal(/\.innerHTML\s*=/u.test(videoJs), false, "preview-video.js must not contain .innerHTML =");

  // Execute preview-video.js UMD/IIFE in isolated vm context to verify syntax + pure geometry helpers
  const sandbox = {
    window: { location: { protocol: "http:", host: "127.0.0.1:1234" }, isSecureContext: true },
    atob: (s) => Buffer.from(s, "base64").toString("binary"),
  };
  vm.runInNewContext(videoJs, sandbox);
  const helpers = sandbox.window.CUAPreviewVideo;
  assert.ok(helpers);
  const plain = (v) => JSON.parse(JSON.stringify(v));
  const vis = plain(helpers.computeContainDisplayRect(500, 400, 1000, 600));
  assert.deepEqual(vis, { x: 0, y: 50, width: 500, height: 300 });
  assert.equal(helpers.pointerToNormalizedContent(10, 10, vis), null);
  assert.deepEqual(plain(helpers.pointerToNormalizedContent(375, 125, vis)), { normX: 0.75, normY: 0.25 });
  const cur = plain(helpers.projectCursor({ x: 750, y: 150 }, { x: 0, y: 0, width: 1000, height: 600 }));
  assert.deepEqual(cur, { visible: true, normX: 0.75, normY: 0.25 });

  // Also parse inline <script> inside src/ui/index.html to guarantee zero JS syntax errors
  const scriptMatches = [...html.matchAll(/<script>([\s\S]*?)<\/script>/gu)];
  assert.equal(scriptMatches.length, 1);
  new vm.Script(scriptMatches[0][1], { filename: "src/ui/index.html" });

  // Verify hidden-pane dormancy & superseded handling in index.html so background tabs never exhaust Chromium's 6-socket pool
  const inlineJs = scriptMatches[0][1];
  assert.match(inlineJs, /function isPaneHidden\(\)/);
  assert.match(inlineJs, /window\.innerWidth === 0 \|\| window\.innerHeight === 0/);
  assert.match(inlineJs, /addEventListener\("visibilitychange",\s*syncPaneVisibility\)/);
  assert.match(inlineJs, /addEventListener\("resize",\s*syncPaneVisibility\)/);
  assert.match(inlineJs, /ResizeObserver/);
  assert.match(inlineJs, /addEventListener\("pagehide",\s*\(\)\s*=>\s*pauseBackgroundStreams\("pagehide"\)\)/);
  assert.match(inlineJs, /addEventListener\("superseded"/);
  assert.match(inlineJs, /videoCtrl\.stop\(reason\)/);

  // Verify renderPermissionsBanner avoids JXA Screen Recording false positives when DesktopHelper has SR
  const bannerFnMatch = scriptMatches[0][1].match(
    /function renderPermissionsBanner\([\s\S]*?\n      \}\n\n      function renderWinMeta/u
  );
  assert.ok(bannerFnMatch, "renderPermissionsBanner function must exist in index.html");
  const bannerFnSrc = bannerFnMatch[0].replace(/\n\n      function renderWinMeta$/u, "");
  const makeStubNode = (tag = "div") => ({
    tag,
    className: "",
    type: "",
    textContent: "",
    children: [],
    listeners: {},
    classList: {
      classes: new Set(),
      add(c) {
        this.classes.add(c);
      },
      remove(c) {
        this.classes.delete(c);
      },
      contains(c) {
        return this.classes.has(c);
      },
    },
    appendChild(child) {
      if (child?.tag === "#fragment") {
        this.children.push(...child.children);
      } else {
        this.children.push(child);
      }
      return child;
    },
    replaceChildren(...nodes) {
      this.children = [];
      for (const n of nodes) this.appendChild(n);
    },
    addEventListener(ev, fn) {
      this.listeners[ev] = fn;
    },
  });
  const permBanner = makeStubNode("div");
  const bannerCtx = {
    permBanner,
    requestHelperPermission: () => {},
    document: {
      createDocumentFragment: () => makeStubNode("#fragment"),
      createElement: (tag) => makeStubNode(tag),
    },
  };
  vm.runInNewContext(`${bannerFnSrc}\nglobalThis.__renderPermissionsBanner = renderPermissionsBanner;`, bannerCtx);
  const renderPermissionsBanner = bannerCtx.__renderPermissionsBanner;

  // Case 1: JXA says screenRecording=false, helper has screenRecordingPreflight=true & needs input monitoring
  renderPermissionsBanner(
    { platform: "darwin", accessibility: true, screenRecording: false },
    {
      desktopHelper: {
        status: "baseline",
        capabilities: {
          screenRecordingPreflight: true,
          inputMonitoringPreflight: false,
          mouseTapActive: false,
          keyTapActive: false,
        },
      },
    }
  );
  assert.equal(permBanner.classList.contains("show"), true);
  assert.equal(permBanner.children[0].textContent.includes("缺少 macOS 权限"), false);
  assert.equal(permBanner.children[0].textContent.includes("基础接管模式"), true);
  assert.deepEqual(
    permBanner.children.slice(1).map((b) => b.textContent),
    ["开启精准输入接管"]
  );

  // Case 2: Enhanced helper with Screen Recording + Input Monitoring hides banner even if stale permissions.screenRecording=false
  renderPermissionsBanner(
    { platform: "darwin", accessibility: true, screenRecording: false },
    {
      desktopHelper: {
        status: "enhanced",
        capabilities: {
          screenRecordingPreflight: true,
          inputMonitoringPreflight: true,
          mouseTapActive: true,
          keyTapActive: true,
        },
      },
    }
  );
  assert.equal(permBanner.classList.contains("show"), false);

  // Case 3: Helper temporarily unavailable while reconnecting surfaces reconnecting hint
  renderPermissionsBanner(
    { platform: "darwin", accessibility: true, screenRecording: true },
    { desktopHelper: { status: "unavailable", reason: "reconnecting", capabilities: {} } }
  );
  assert.equal(permBanner.classList.contains("show"), true);
  assert.equal(permBanner.children[0].textContent.includes("正在重连"), true);
});

test("PreviewVideoController re-emits rendered on resize generation change and enforces transient fallback retryCooldownMs", async () => {
  const videoJs = readFileSync(PREVIEW_VIDEO_JS_PATH, "utf8");
  const { avcC } = buildSampleAvcC();
  const sockets = [];
  const apiPosts = [];
  let subscribeCalls = 0;

  class FakeWebSocket {
    constructor(url, protocols) {
      this.url = url;
      this.protocols = protocols;
      this.binaryType = "";
      this.onmessage = null;
      this.onerror = null;
      this.onclose = null;
      sockets.push(this);
    }
    close() {}
  }

  class FakeEncodedVideoChunk {
    constructor(init) {
      this.init = init;
    }
  }

  class FakeVideoDecoder {
    constructor(init) {
      this.output = init.output;
      this.error = init.error;
      this.state = "unconfigured";
      this.decodeQueueSize = 0;
    }
    static async isConfigSupported() {
      return { supported: true };
    }
    configure() {
      this.state = "configured";
    }
    decode(chunk) {
      let closed = false;
      this.output({
        displayWidth: chunk?.init?.type === "key" ? 800 : 800,
        codedWidth: 800,
        codedHeight: 600,
        close() {
          closed = true;
        },
      });
      assert.equal(closed, true);
    }
    close() {
      this.state = "closed";
    }
  }

  const sandbox = {
    window: { location: { protocol: "http:", host: "127.0.0.1:4321" }, isSecureContext: true },
    atob: (s) => Buffer.from(s, "base64").toString("binary"),
    TextDecoder,
    Uint8Array,
    ArrayBuffer,
    DataView,
    Date,
    Math,
    setTimeout,
    clearTimeout,
    VideoDecoder: FakeVideoDecoder,
    EncodedVideoChunk: FakeEncodedVideoChunk,
    WebSocket: FakeWebSocket,
  };
  sandbox.window.VideoDecoder = FakeVideoDecoder;
  sandbox.window.EncodedVideoChunk = FakeEncodedVideoChunk;
  sandbox.window.WebSocket = FakeWebSocket;
  vm.runInNewContext(videoJs, sandbox);

  const canvas = {
    width: 0,
    height: 0,
    getContext() {
      return {
        drawImage() {},
        clearRect() {},
      };
    },
  };

  const transportEvents = [];
  const ctrl = new sandbox.window.CUAPreviewVideo.PreviewVideoController({
    canvas,
    retryCooldownMs: 5000,
    getToken: () => "tok-1",
    getBrokerBootId: () => "boot-1",
    onH264Frame: () => {},
    onTransportChange: (ev) => transportEvents.push(ev),
    apiPost: async (pathUrl, body) => {
      apiPosts.push({ pathUrl, body });
      if (pathUrl === "/api/video/subscribe") {
        subscribeCalls += 1;
        return {
          mode: "probe",
          streamId: 9,
          wsPath: "/ws/video?viewId=" + body.viewId,
          firstFrameTimeoutMs: 2000,
        };
      }
      return { ok: true };
    },
  });

  const toAb = (buf) => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);

  ctrl.syncTarget({ targetKey: "pid:7001:wid:501", activeApp: "com.lemon.lvpro", streamPaused: false });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(subscribeCalls, 1);
  assert.equal(sockets.length, 1);

  // Generation 1 config + IDR
  const cfg1 = encodeVideoPacket({
    type: VIDEO_PACKET_TYPE.CONFIG,
    streamId: 9,
    generation: 1,
    seq: 1,
    payload: Buffer.from(
      JSON.stringify({
        codec: "avc1.42c01f",
        codedWidth: 800,
        codedHeight: 600,
        avcC: avcC.toString("base64"),
        targetKey: "pid:7001:wid:501",
        geometryRev: 1,
      })
    ),
  });
  sockets[0].onmessage({ data: toAb(cfg1) });
  await new Promise((r) => setTimeout(r, 10));
  const idr1 = encodeVideoPacket({
    type: VIDEO_PACKET_TYPE.ACCESS_UNIT,
    streamId: 9,
    generation: 1,
    seq: 1,
    flags: 1,
    payload: Buffer.from([0x00, 0x00, 0x00, 0x02, 0x65, 0x00]),
  });
  sockets[0].onmessage({ data: toAb(idr1) });
  await new Promise((r) => setTimeout(r, 10));

  const rendered1 = apiPosts.filter((p) => p.pathUrl === "/api/video/control" && p.body.action === "rendered");
  assert.equal(rendered1.length, 1);
  assert.equal(rendered1[0].body.generation, 1);
  assert.equal(ctrl.renderedGeneration, 1);
  assert.equal(ctrl.hasDrawnFirstFrame, true);

  // Generation 2 resize config + IDR while hasDrawnFirstFrame is already true must emit a second rendered!
  const cfg2 = encodeVideoPacket({
    type: VIDEO_PACKET_TYPE.CONFIG,
    streamId: 9,
    generation: 2,
    seq: 2,
    payload: Buffer.from(
      JSON.stringify({
        codec: "avc1.42c01f",
        codedWidth: 1024,
        codedHeight: 768,
        avcC: avcC.toString("base64"),
        targetKey: "pid:7001:wid:501",
        geometryRev: 2,
      })
    ),
  });
  sockets[0].onmessage({ data: toAb(cfg2) });
  await new Promise((r) => setTimeout(r, 10));
  const idr2 = encodeVideoPacket({
    type: VIDEO_PACKET_TYPE.ACCESS_UNIT,
    streamId: 9,
    generation: 2,
    seq: 1,
    flags: 1,
    payload: Buffer.from([0x00, 0x00, 0x00, 0x02, 0x65, 0x01]),
  });
  sockets[0].onmessage({ data: toAb(idr2) });
  await new Promise((r) => setTimeout(r, 10));

  const renderedAll = apiPosts.filter((p) => p.pathUrl === "/api/video/control" && p.body.action === "rendered");
  assert.equal(renderedAll.length, 2);
  assert.equal(renderedAll[1].body.generation, 2);
  assert.equal(ctrl.renderedGeneration, 2);

  // Transient fallback sets cooldown; immediate syncTarget polls must NOT thrash /api/video/subscribe
  ctrl.triggerFallback("ws_closed", false);
  assert.equal(ctrl.mode, "jpeg");
  assert.ok(ctrl.retryNotBeforeAt > Date.now());
  ctrl.syncTarget({ targetKey: "pid:7001:wid:501", activeApp: "com.lemon.lvpro", streamPaused: false });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(subscribeCalls, 1, "Repeated syncTarget within retryCooldownMs must not resubscribe");

  // Switching targetKey clears cooldown and subscribes immediately
  ctrl.syncTarget({ targetKey: "pid:7001:wid:502", activeApp: "com.lemon.lvpro", streamPaused: false });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(subscribeCalls, 2);
  ctrl.stop("test_done");
});

test("H.264 sourceCropPx uses 9-arg cropped drawImage, geometryVerified:false marks readOnly, and live CUADesktopHelper --self-test-encoder emits IDR", async () => {
  const videoJs = readFileSync(PREVIEW_VIDEO_JS_PATH, "utf8");
  const { avcC } = buildSampleAvcC();
  const drawCalls = [];
  const sockets = [];

  class FakeWebSocket {
    constructor(url) {
      this.url = url;
      sockets.push(this);
    }
    close() {}
  }
  class FakeEncodedVideoChunk {
    constructor(init) {
      this.init = init;
    }
  }
  class FakeVideoDecoder {
    constructor(init) {
      this.output = init.output;
      this.state = "unconfigured";
      this.decodeQueueSize = 0;
    }
    static async isConfigSupported() {
      return { supported: true };
    }
    configure() {
      this.state = "configured";
    }
    decode() {
      this.output({ displayWidth: 1000, codedWidth: 1000, codedHeight: 600, close() {} });
    }
    close() {
      this.state = "closed";
    }
  }

  const sandbox = {
    window: { location: { protocol: "http:", host: "127.0.0.1:4322" }, isSecureContext: true },
    atob: (s) => Buffer.from(s, "base64").toString("binary"),
    TextDecoder,
    Uint8Array,
    ArrayBuffer,
    DataView,
    Date,
    Math,
    setTimeout,
    clearTimeout,
    VideoDecoder: FakeVideoDecoder,
    EncodedVideoChunk: FakeEncodedVideoChunk,
    WebSocket: FakeWebSocket,
  };
  sandbox.window.VideoDecoder = FakeVideoDecoder;
  sandbox.window.EncodedVideoChunk = FakeEncodedVideoChunk;
  sandbox.window.WebSocket = FakeWebSocket;
  vm.runInNewContext(videoJs, sandbox);

  const canvas = {
    width: 0,
    height: 0,
    getContext() {
      return {
        drawImage(...args) {
          drawCalls.push(args);
        },
      };
    },
  };
  const ctrl = new sandbox.window.CUAPreviewVideo.PreviewVideoController({
    canvas,
    getToken: () => "tok",
    getBrokerBootId: () => "boot",
    apiPost: async (pathUrl) =>
      pathUrl === "/api/video/subscribe"
        ? { mode: "probe", streamId: 12, wsPath: "/ws/video?viewId=crop", firstFrameTimeoutMs: 2000 }
        : { ok: true },
  });
  const toAb = (buf) => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);

  ctrl.syncTarget({ targetKey: "v1|7001||501|1", activeApp: "com.lemon.lvpro", streamPaused: false });
  await new Promise((r) => setTimeout(r, 15));
  sockets[0].onmessage({
    data: toAb(
      encodeVideoPacket({
        type: VIDEO_PACKET_TYPE.CONFIG,
        streamId: 12,
        generation: 1,
        payload: Buffer.from(
          JSON.stringify({
            codec: "avc1.42c01f",
            codedWidth: 1000,
            codedHeight: 600,
            sourceCropPx: { x: 20, y: 10, width: 900, height: 540 },
            avcC: avcC.toString("base64"),
            targetKey: "v1|7001||501|1",
            geometryRev: 1,
          })
        ),
      })
    ),
  });
  await new Promise((r) => setTimeout(r, 10));
  sockets[0].onmessage({
    data: toAb(
      encodeVideoPacket({
        type: VIDEO_PACKET_TYPE.ACCESS_UNIT,
        streamId: 12,
        generation: 1,
        seq: 1,
        flags: 1,
        payload: Buffer.from([0x00, 0x00, 0x00, 0x02, 0x65, 0x00]),
      })
    ),
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(canvas.width, 900);
  assert.equal(canvas.height, 540);
  assert.equal(drawCalls.length, 1);
  assert.equal(drawCalls[0].length, 9);
  assert.deepEqual(drawCalls[0].slice(1), [20, 10, 900, 540, 0, 0, 900, 540]);
  ctrl.stop("test_done");

  // Unverified ScreenCaptureKit contentRect geometry downgrades PreviewStreamManager target to readOnly
  const server = http.createServer();
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const wsHub = new VideoWebSocketHub({ server, getBrokerBootId: () => "boot-ro" });
  const manager = new PreviewStreamManager({
    brokerBootId: "boot-ro",
    desktopHelperClient: { available: false },
    wsHub,
  });
  try {
    const g = manager.syncActiveGeometry({
      pid: 7001,
      windowId: 501,
      windowBoundsPt: { x: 0, y: 0, width: 800, height: 600 },
      jxaTrusted: true,
    });
    assert.equal(g.readOnly, false);
    const s = await manager.subscribe({ viewId: "v-ro", targetKey: g.targetKey });
    assert.equal(s.mode, "jpeg"); // no helper -> verify handler directly via fake helper path
    const mgr2 = new PreviewStreamManager({
      brokerBootId: "boot-ro",
      desktopHelperClient: {
        available: true,
        videoAvailable: true,
        getDiagnostics() {
          return {
            available: true,
            videoAvailable: true,
            capabilities: { screenRecordingPreflight: true },
          };
        },
        async startStream() {
          return { streamId: 55, codedWidth: 800, codedHeight: 600 };
        },
        async stopStream() {
          return true;
        },
      },
      wsHub,
    });
    const g2 = mgr2.syncActiveGeometry({
      pid: 7001,
      windowId: 502,
      windowBoundsPt: { x: 0, y: 0, width: 800, height: 600 },
      jxaTrusted: true,
    });
    const sub2 = await mgr2.subscribe({ viewId: "v-ro2", targetKey: g2.targetKey });
    assert.equal(sub2.mode, "probe");
    const cfgBuf = Buffer.from(
      JSON.stringify({
        codec: "avc1.42c01f",
        codedWidth: 800,
        codedHeight: 600,
        avcC: avcC.toString("base64"),
        targetKey: g2.targetKey,
        geometryRev: 1,
        geometryVerified: false,
      })
    );
    mgr2.handleVideoPacket({
      type: VIDEO_PACKET_TYPE.CONFIG,
      flags: 0,
      streamId: 55,
      generation: 1,
      seq: 0,
      ptsUs: 100n,
      durationUs: 0,
      payload: cfgBuf,
      rawPacket: encodeVideoPacket({
        type: VIDEO_PACKET_TYPE.CONFIG,
        streamId: 55,
        generation: 1,
        ptsUs: 100n,
        payload: cfgBuf,
      }),
    });
    const roGeom = mgr2.getGeometry(g2.targetKey);
    assert.equal(roGeom.readOnly, true);
    assert.equal(roGeom.readOnlyReason, "unverified_sc_geometry");
    await mgr2.closeAll();
  } finally {
    await manager.closeAll();
    wsHub.closeAll();
    await new Promise((r) => server.close(r));
  }

  if (process.platform === "darwin") {
    const encRes = await runDesktopHelperEncoderSelfTest(DESKTOP_HELPER_BIN_PATH);
    assert.equal(encRes.ok, true, `Expected hardware H.264 self-test pass: ${JSON.stringify(encRes)}`);
    assert.equal(encRes.isIdr, true);
    assert.equal(encRes.auBytes > 0, true);
  }
});

test("Codex 6.2 regressions: WS permessage-deflate upgrade, strict Close validation, viewId H.264 frameRef, and pinned OCU fallback block", async () => {
  const { avcC } = buildSampleAvcC();
  let port = 0;
  let lastNeedIdrStream = 0;
  const wsHub = new VideoWebSocketHub({
    brokerBootId: "boot-codex62",
    getPort: () => port,
    onSubscriberNeedIdr: (sub) => {
      lastNeedIdrStream = sub.streamId;
    },
  });
  const server = http.createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });
  wsHub.attach(server);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  port = server.address().port;

  try {
    // 1. Client offering permessage-deflate upgrades cleanly (101) without echoing extensions,
    // and malformed 1-byte Close frame receives RFC6455 1002 close frame.
    const ticket = wsHub.issueTicket({
      viewId: "v-ext-1",
      targetKey: "100:100.0:200:1",
      streamId: 11,
    });
    const cli = new WsTestClient(port, `/api/video/ws?ticket=${ticket}`, {
      headers: { "Sec-WebSocket-Extensions": "permessage-deflate; client_max_window_bits" },
    });
    const res = await cli.connect();
    assert.equal(res.upgraded, true, `Expected 101 upgrade with permessage-deflate offer: ${JSON.stringify(res)}`);
    assert.equal(/sec-websocket-extensions/iu.test(res.headers || ""), false);

    cli.socket.write(makeWsMaskedControlFrame(0x8, Buffer.from([0x03])));
    await new Promise((r) => setTimeout(r, 70));
    const closeFrame = cli.frames.find((f) => f.opcode === 0x8);
    assert.ok(closeFrame, "Expected server Close frame before destroy");
    assert.equal(closeFrame.payload.readUInt16BE(0), 1002);
    cli.close();

    // 2. PreviewStreamManager.validateH264FrameRef enforces viewId + active H264 view + generation
    const manager = new PreviewStreamManager({
      brokerBootId: "boot-codex62",
      desktopHelperClient: {
        available: true,
        videoAvailable: true,
        getDiagnostics: () => ({
          available: true,
          videoAvailable: true,
          capabilities: { screenRecordingPreflight: true },
        }),
        startStream: async () => ({
          streamId: 21,
          targetKey: "100:100.0:201:1",
          geometryRev: 1,
          codedWidth: 640,
          codedHeight: 360,
        }),
        requestKeyframe: async () => ({ ok: true }),
        stopStream: async () => ({ ok: true }),
      },
      wsHub,
      onStateChanged: () => {},
    });
    const geom = manager.syncActiveGeometry({
      pid: 100,
      processToken: "100:100.0",
      windowId: 201,
      explicitWindowId: true,
      windowBoundsPt: { x: 0, y: 0, width: 640, height: 360 },
      previewPixelSize: { width: 640, height: 360 },
      actionPixelSize: { width: 640, height: 360 },
      jxaTrusted: true,
    });
    const sub = await manager.subscribe({ viewId: "v-issued", targetKey: geom.targetKey });
    assert.equal(sub.mode, "probe");
    assert.ok(sub.wsPath);
    const cfgBuf = Buffer.from(
      JSON.stringify({
        codec: "avc1.42c01f",
        avcC: avcC.toString("base64"),
        codedWidth: 640,
        codedHeight: 360,
        displayWidth: 640,
        displayHeight: 360,
        targetKey: geom.targetKey,
        geometryRev: 1,
      })
    );
    manager.handleVideoPacket({
      type: VIDEO_PACKET_TYPE.CONFIG,
      flags: 0,
      streamId: 21,
      generation: 1,
      seq: 0,
      ptsUs: 100n,
      durationUs: 0,
      payload: cfgBuf,
      rawPacket: encodeVideoPacket({
        type: VIDEO_PACKET_TYPE.CONFIG,
        streamId: 21,
        generation: 1,
        ptsUs: 100n,
        payload: cfgBuf,
      }),
    });
    await manager.handleControl({ viewId: "v-issued", action: "decode_ready", streamId: 21, subscriptionId: sub.subscriptionId, generation: 1 });
    await manager.handleControl({ viewId: "v-issued", action: "rendered", streamId: 21, subscriptionId: sub.subscriptionId, generation: 1, seq: 1 });

    assert.equal(
      manager.validateH264FrameRef({
        transport: "h264",
        viewId: "v-issued",
        streamId: 21,
        generation: 1,
        targetKey: geom.targetKey,
      }).ok,
      true
    );
    assert.equal(
      manager.validateH264FrameRef({
        transport: "h264",
        viewId: "v-forged",
        streamId: 21,
        generation: 1,
        targetKey: geom.targetKey,
      }).code,
      "STALE_VIEW"
    );
    await manager.handleControl({ viewId: "v-issued", action: "fallback", streamId: 21, subscriptionId: sub.subscriptionId, reason: "test_drop" });
    assert.equal(
      manager.validateH264FrameRef({
        transport: "h264",
        viewId: "v-issued",
        streamId: 21,
        generation: 1,
        targetKey: geom.targetKey,
      }).code,
      "STALE_VIEW"
    );
    await manager.closeAll();

    // 3. Pinned window MUST NOT fall back to unpinned OCU get_app_state screenshot when helper JPEG fails
    let ocuUnpinnedScreenshotCalls = 0;
    const pinnedSock = path.join(tmpdir(), `cua-pinned-noocu-${process.pid}-${Date.now()}.sock`);
    const fakeHelper = {
      available: true,
      getDiagnostics: () => ({
        available: true,
        capabilities: {
          screenRecordingPreflight: true,
          inputMonitoringPreflight: true,
          mouseTapActive: false,
          keyTapActive: false,
          hotkeyActive: false,
        },
      }),
      listWindows: async () => [
        { pid: process.pid, processToken: `${process.pid}:1`, windowId: 801, layer: 0, title: "Main", alpha: 1, onScreen: true, boundsPt: { x: 0, y: 0, width: 800, height: 600 } },
        { pid: process.pid, processToken: `${process.pid}:1`, windowId: 802, layer: 0, title: "Child", alpha: 1, onScreen: true, boundsPt: { x: 50, y: 50, width: 400, height: 300 } },
      ],
      captureWindowJpeg: async () => null,
      start: async function () { return this.getDiagnostics(); },
      setTakeoverTargets: async () => true,
      resetTakeoverLatch: async () => true,
      probe: async function () { return this.getDiagnostics(); },
      close: async () => {},
    };
    const peerMock = {
      async listTools() {
        return { tools: [{ name: "list_apps" }, { name: "get_app_state" }] };
      },
      async callTool(name, args) {
        if (name === "list_apps") {
          return { isError: false, content: [{ type: "text", text: "PinnedApp — com.example.Pin [running]" }] };
        }
        if (name === "get_app_state") {
          if (args?.include_screenshot !== false) {
            ocuUnpinnedScreenshotCalls += 1;
          }
          return {
            isError: false,
            content: [{ type: "text", text: `App=com.example.Pin (pid ${process.pid})\nWindow: "Main", App: PinnedApp.\n` }],
          };
        }
        return { isError: true, content: [{ type: "text", text: `unknown ${name}` }] };
      },
      close() {},
    };
    const pinBroker = new ComputerUseBrokerServer({
      webPort: 0,
      uiToken: "pin-tok",
      socketPath: pinnedSock,
      infoPath: null,
      streamIntervalMs: 35,
      actionPeer: peerMock,
      streamPeer: peerMock,
      desktopHelperClient: fakeHelper,
      permissionsFn: async () => ({ platform: "darwin", accessibility: true, screenRecording: true }),
      runningAppIdentityFn: async () => ({ pid: process.pid, bundleId: "com.example.Pin", processToken: `${process.pid}:1` }),
      axBridge: { enabled: true, async checkPermissions() { return { accessibility: true, screenRecording: true }; }, async close() {} },
    });
    await pinBroker.start();
    try {
      await pinBroker.executeToolCall("list_apps", {}, { source: "ai" });
      await fetch(`http://127.0.0.1:${pinBroker.webPort}/api/select-app`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Sidecar-Token": "pin-tok" },
        body: JSON.stringify({ app: "com.example.Pin", windowId: 802 }),
      });
      await pinBroker.webAdapter.captureStreamTick();
      assert.equal(
        ocuUnpinnedScreenshotCalls,
        0,
        "Pinned window select-app and background stream must NEVER capture unpinned OCU screenshots"
      );
      assert.equal(pinBroker.state.streamPaused, true);
      assert.equal(pinBroker.state.streamPausedReason, "pinned_window_capture_unavailable");
    } finally {
      await pinBroker.close();
    }
  } finally {
    wsHub.closeAll();
    await new Promise((r) => server.close(r));
    void lastNeedIdrStream;
  }
});

test("M4 telemetry privacy & zero stream side effects: actionMetricsV1 records histograms/coverage without video streams, pixels, or sensitive strings", async () => {
  const { ActionMetricsRegistry, ACTION_METRIC_LATENCY_BUCKETS_MS } = await import("../src/action-metrics.mjs");
  const { verifyWindowState } = await import("../src/state-verifier.mjs");

  const metrics = new ActionMetricsRegistry();
  metrics.recordDispatchAttempt();
  metrics.recordReadbackFirst(35);
  metrics.recordTransitionRetry(220);
  metrics.recordHotTarget(true);
  metrics.recordHotTarget(false);
  metrics.recordNativeDialogTransition();

  const verifyOut = await verifyWindowState({
    expectedTarget: { bundleId: "com.example.App", pid: 100, processToken: "100:1", windowId: 500 },
    predicates: [{ kind: "text", match: "equals", text: "SENSITIVE_SECRET_TEXT", present: true }],
    timeoutMs: 0,
    actionMetrics: metrics,
    readObservation: async () => ({
      ok: true,
      sourceTrusted: true,
      target: { bundleId: "com.example.App", pid: 100, processToken: "100:1", windowId: 500 },
      pid: 100,
      windowId: 500,
      title: "Private Document Title - SecretURL",
      walk_complete: true,
      elements_complete: true,
      observations_truncated: false,
      complete: true,
      incompleteReasons: [],
      observations: [{ kind: "control", role: "AXButton", text: "SENSITIVE_SECRET_TEXT" }],
    }),
  });
  assert.equal(verifyOut.status, "satisfied");

  const snap = metrics.snapshot();
  assert.deepEqual(snap.readbackFirstMs.buckets, ACTION_METRIC_LATENCY_BUCKETS_MS);
  assert.equal(snap.readbackFirstMs.count, 1);
  assert.equal(snap.transitionRetryCount, 1);
  assert.equal(snap.transitionRetryWaitMs.count, 1);
  assert.equal(snap.verifySamples, 1);
  assert.equal(snap.verifyOutcomeCounts.satisfied, 1);
  assert.equal(snap.hotTargetAtDispatch, 1);
  assert.equal(snap.hotTargetUnavailable, 1);
  assert.equal(snap.rendererCoverageCounts.complete, 1);
  assert.equal(snap.nativeDialogTransitionCount, 1);

  const serialized = JSON.stringify(snap);
  assert.equal(serialized.includes("SENSITIVE_SECRET_TEXT"), false);
  assert.equal(serialized.includes("Private Document Title"), false);
  assert.equal(serialized.includes("SecretURL"), false);

  // Also ensure querying state/get for actionMetricsV1 on a clean broker starts ZERO video streams or frame captures
  let streamCaptureCalls = 0;
  const sock = `/tmp/cua-m4-metrics-novid-${process.pid}.sock`;
  const fakePeer = {
    async listTools() {
      return { tools: [] };
    },
    async callTool() {
      return { isError: true, content: [{ type: "text", text: "unexpected_peer_call" }] };
    },
    close() {},
  };
  const broker = new ComputerUseBrokerServer({
    webPort: 0,
    uiToken: "novid-tok",
    socketPath: sock,
    actionPeer: fakePeer,
    streamPeer: fakePeer,
    launchHelperOnStart: false,
    permissionsFn: async () => ({ platform: "darwin", accessibility: true, screenRecording: true }),
    desktopHelperClient: {
      available: false,
      getDiagnostics: () => ({ status: "unavailable" }),
      captureWindowJpeg: async () => {
        streamCaptureCalls += 1;
        return null;
      },
      start: async () => ({}),
      close: async () => {},
    },
  });
  await broker.start();
  try {
    const res = await fetch(`http://127.0.0.1:${broker.webPort}/api/state?token=novid-tok`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.headlessStats.actionMetricsV1.mutationAttempts, 0);
    assert.equal(streamCaptureCalls, 0);
  } finally {
    await broker.close();
  }
});

test("P0-1 video & UI isolation: getViewTransportSummary(null) avoids cross-view H.264 leak, pagehide sends scope, and index.html emits sanitized 3-phase handshake", async () => {
  // 1. PreviewStreamManager: empty targetKey never leaks another target's H.264 mode, and allowActiveFallback=false never picks activeTargetKey
  const server = http.createServer();
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const wsHub = new VideoWebSocketHub({ server, getBrokerBootId: () => "boot-iso" });
  const manager = new PreviewStreamManager({
    brokerBootId: "boot-iso",
    desktopHelperClient: {
      available: true,
      videoAvailable: true,
      getDiagnostics: () => ({
        available: true,
        videoAvailable: true,
        capabilities: { screenRecordingPreflight: true },
      }),
      startStream: async () => ({ streamId: 88, codedWidth: 800, codedHeight: 600 }),
      stopStream: async () => true,
    },
    wsHub,
  });
  try {
    const g = manager.syncActiveGeometry({
      pid: 9001,
      windowId: 101,
      windowBoundsPt: { x: 0, y: 0, width: 800, height: 600 },
      jxaTrusted: true,
      selectAsActive: true,
    });
    const sub = await manager.subscribe({ viewId: "view-A", targetKey: g.targetKey });
    assert.equal(sub.mode, "probe");
    const cfg = Buffer.from(
      JSON.stringify({
        codec: "avc1.42c01f",
        codedWidth: 800,
        codedHeight: 600,
        avcC: buildSampleAvcC().avcC.toString("base64"),
        targetKey: g.targetKey,
        geometryRev: 1,
      })
    );
    manager.handleVideoPacket({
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
    await manager.handleControl({
      viewId: "view-A",
      brokerBootId: "boot-iso",
      action: "rendered",
      streamId: 88,
      subscriptionId: sub.subscriptionId,
      generation: 1,
      seq: 1,
    });
    assert.equal(manager.getViewTransportSummary(g.targetKey).transport, "h264");
    assert.equal(manager.getViewTransportSummary(null).transport, "jpeg");
    assert.equal(manager.getViewTransportSummary("").transport, "jpeg");

    const scopedNoTarget = await manager.subscribe({
      viewId: "view-B",
      targetKey: null,
      allowActiveFallback: false,
    });
    assert.equal(scopedNoTarget.mode, "jpeg");
    assert.equal(scopedNoTarget.reason, "no_target_window");
    assert.equal(scopedNoTarget.targetKey, null);
  } finally {
    await manager.closeAll();
    wsHub.closeAll();
    await new Promise((r) => server.close(r));
  }

  // 2. preview-video.js keepalive unsubscribe on pagehide includes scope & X-Sidecar-Scope
  const videoJs = readFileSync(PREVIEW_VIDEO_JS_PATH, "utf8");
  const keepaliveReqs = [];
  const winBox = {
    location: { protocol: "http:", host: "127.0.0.1:4321" },
    isSecureContext: true,
    fetch: async (url, init) => {
      keepaliveReqs.push({ url, init });
      return { ok: true };
    },
  };
  winBox.window = winBox;
  vm.createContext(winBox);
  vm.runInContext(videoJs, winBox);
  const ctrl = new winBox.CUAPreviewVideo.PreviewVideoController({
    canvas: { width: 100, height: 100, getContext: () => ({ drawImage() {} }) },
    apiPost: async () => ({ ok: true }),
    getToken: () => "tok-kh",
    getScope: () => "paseo:kh-1",
    getBrokerBootId: () => "boot-kh",
  });
  ctrl.hadServerView = true;
  ctrl.stop("pagehide");
  assert.equal(keepaliveReqs.length, 1);
  assert.match(keepaliveReqs[0].url, /scope=paseo%3Akh-1/);
  assert.equal(keepaliveReqs[0].init.headers["X-Sidecar-Scope"], "paseo:kh-1");

  // 3. index.html emits ONLY sanitized {type:"cua:preview-status", phase:"ready"|"state"|"frame"} on real draw,
  // drops mismatched scopeId, and never leaks token/title/AX/pixels in postMessage payloads
  const uiHtml = readFileSync(UI_HTML_PATH, "utf8");
  assert.equal(/\.innerHTML\s*=/u.test(uiHtml), false);
  const scriptMatch = /<script>\s*([\s\S]*?)\s*<\/script>\s*<\/body>/u.exec(uiHtml);
  assert.ok(scriptMatch, "Expected inline script in src/ui/index.html");

  const postedMessages = [];
  const makeEl = (id) => {
    const listeners = new Map();
    const el = {
      id,
      value: "",
      textContent: "",
      options: [],
      style: {},
      classList: {
        _set: new Set(),
        toggle(c, force) {
          if (force === undefined) {
            if (this._set.has(c)) this._set.delete(c);
            else this._set.add(c);
          } else if (force) this._set.add(c);
          else this._set.delete(c);
        },
        add(c) {
          this._set.add(c);
        },
        remove(c) {
          this._set.delete(c);
        },
        contains(c) {
          return this._set.has(c);
        },
      },
      attributes: new Map(),
      getAttribute(k) {
        return this.attributes.get(k) ?? null;
      },
      setAttribute(k, v) {
        this.attributes.set(k, String(v));
      },
      addEventListener(ev, fn) {
        listeners.set(ev, fn);
      },
      replaceChildren() {},
      appendChild() {},
      getContext() {
        return { drawImage() {} };
      },
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 320, height: 240 }),
    };
    return el;
  };
  const els = new Map();
  let lastImage = null;
  let videoCtrlOpts = null;
  const htmlBox = {
    URLSearchParams,
    Date,
    Math,
    Number,
    String,
    Boolean,
    Array,
    JSON,
    Set,
    Map,
    encodeURIComponent,
    setTimeout,
    clearTimeout,
    document: {
      hidden: false,
      getElementById(id) {
        if (!els.has(id)) els.set(id, makeEl(id));
        return els.get(id);
      },
      createElement: () => makeEl("dyn"),
      createDocumentFragment: () => ({ appendChild() {} }),
      createTextNode: (t) => ({ textContent: t }),
      addEventListener() {},
      querySelectorAll: () => [],
      documentElement: {},
    },
    Image: class FakeImage {
      constructor() {
        this.naturalWidth = 400;
        this.naturalHeight = 300;
        lastImage = this;
      }
      set src(_v) {
        queueMicrotask(() => {
          if (htmlBox.__failNextImage) this.onerror?.();
          else this.onload?.();
        });
      }
    },
    EventSource: class FakeEventSource {
      constructor() {
        this.listeners = new Map();
        htmlBox.__latestEs = this;
      }
      addEventListener(type, fn) {
        this.listeners.set(type, fn);
      }
      emit(type, payload) {
        this.listeners.get(type)?.({ data: JSON.stringify(payload) });
      }
      close() {}
    },
    fetch: async (url) => {
      if (String(url).includes("/api/state")) {
        return {
          ok: true,
          async json() {
            return {
              brokerBootId: "boot-ui",
              scopeId: "paseo:ui-1",
              activeApp: "com.apple.TextEdit",
              windowTitle: "TOP_SECRET_TITLE",
              targetKey: "tk-ui-1",
              frameSeq: 1,
              hasFrame: true,
              paused: false,
              streamPaused: false,
              runningApps: [],
              availableWindows: [],
              recentActions: [],
            };
          },
        };
      }
      return { ok: true, async json() { return {}; } };
    },
  };
  htmlBox.window = {
    location: { search: "?token=SUPER_SECRET_TOK&scope=paseo%3Aui-1" },
    innerWidth: 400,
    innerHeight: 600,
    parent: {
      postMessage(msg) {
        postedMessages.push(msg);
      },
    },
    addEventListener() {},
    CUAPreviewVideo: {
      PreviewVideoController: class FakeVideoCtrl {
        constructor(opts) {
          videoCtrlOpts = opts;
        }
        syncTarget() {}
        stop() {}
        resetCapabilitySuppression() {}
      },
    },
  };
  htmlBox.window.document = htmlBox.document;
  vm.createContext(htmlBox);
  vm.runInContext(scriptMatch[1], htmlBox);

  await new Promise((r) => setTimeout(r, 40));
  assert.ok(lastImage);
  assert.equal(postedMessages.some((m) => m.phase === "ready"), true);
  assert.equal(postedMessages.some((m) => m.phase === "state" && m.hasTarget === true), true);
  assert.equal(
    postedMessages.some((m) => m.phase === "frame" && m.transport === "jpeg"),
    true
  );

  // Trigger H.264 frame callback -> also emits frame
  videoCtrlOpts.onH264Frame({
    frameRef: { targetKey: "tk-ui-1", generation: 2, seq: 1 },
    codedWidth: 400,
    codedHeight: 300,
  });
  assert.equal(
    postedMessages.some((m) => m.phase === "frame" && m.transport === "h264" && m.targetGeneration === 1),
    true
  );

  // Switch active target via SSE -> targetGeneration strictly increments with zero metadata leak
  htmlBox.__latestEs?.emit("state", {
    brokerBootId: "boot-ui",
    scopeId: "paseo:ui-1",
    activeApp: "com.example.BetaSecretApp",
    windowTitle: "TOP_SECRET_TITLE",
    targetKey: "tk-ui-2",
    frameSeq: 2,
    hasFrame: true,
    paused: false,
    streamPaused: false,
    runningApps: [],
    availableWindows: [],
    recentActions: [],
  });
  await new Promise((r) => setTimeout(r, 40));
  const stateMessages = postedMessages.filter((m) => m.phase === "state" && m.hasTarget === true);
  assert.ok(stateMessages.some((m) => m.targetGeneration === 1));
  assert.ok(stateMessages.some((m) => m.targetGeneration === 2));
  assert.ok(
    postedMessages.some((m) => m.phase === "frame" && m.transport === "jpeg" && m.targetGeneration === 2)
  );

  // Stale H.264 frame callback from previous target (tk-ui-1) after switch to tk-ui-2 must be ignored
  videoCtrlOpts.onH264Frame({
    frameRef: { targetKey: "tk-ui-1", generation: 2, seq: 2 },
    codedWidth: 400,
    codedHeight: 300,
  });
  assert.equal(
    postedMessages.some((m) => m.phase === "frame" && m.transport === "h264" && m.targetGeneration === 2),
    false
  );

  // Same-app, different-window transition where Window C SSE `frame` arrives BEFORE `state`:
  // failed Window C render still bumps targetGeneration immediately and emits no `frame` until recovery.
  const countBeforeWinC = postedMessages.length;
  htmlBox.__failNextImage = true;
  htmlBox.__latestEs?.emit("frame", {
    brokerBootId: "boot-ui",
    scopeId: "paseo:ui-1",
    targetKey: "tk-ui-3",
    windowId: 303,
    geometryRev: 1,
    frameSeq: 3,
  });
  await new Promise((r) => setTimeout(r, 40));
  htmlBox.__latestEs?.emit("state", {
    brokerBootId: "boot-ui",
    scopeId: "paseo:ui-1",
    activeApp: "com.example.BetaSecretApp",
    windowTitle: "TOP_SECRET_TITLE_3",
    targetKey: "tk-ui-3",
    frameSeq: 3,
    hasFrame: true,
    paused: false,
    streamPaused: false,
    runningApps: [],
    availableWindows: [],
    recentActions: [],
  });
  await new Promise((r) => setTimeout(r, 40));
  const winCBeforeRecovery = postedMessages.slice(countBeforeWinC);
  assert.ok(winCBeforeRecovery.some((m) => m.phase === "state" && m.hasTarget === true && m.targetGeneration === 3));
  assert.equal(winCBeforeRecovery.some((m) => m.phase === "frame" && m.targetGeneration === 3), false);

  htmlBox.__failNextImage = false;
  htmlBox.__latestEs?.emit("frame", {
    brokerBootId: "boot-ui",
    scopeId: "paseo:ui-1",
    targetKey: "tk-ui-3",
    windowId: 303,
    geometryRev: 1,
    frameSeq: 4,
  });
  await new Promise((r) => setTimeout(r, 40));
  assert.ok(
    postedMessages.some((m) => m.phase === "frame" && m.transport === "jpeg" && m.targetGeneration === 3)
  );

  const serializedMsgs = JSON.stringify(postedMessages);
  assert.equal(serializedMsgs.includes("SUPER_SECRET_TOK"), false);
  assert.equal(serializedMsgs.includes("TOP_SECRET_TITLE"), false);
  assert.equal(serializedMsgs.includes("tk-ui-1"), false);
  assert.equal(serializedMsgs.includes("tk-ui-2"), false);
  assert.equal(serializedMsgs.includes("tk-ui-3"), false);
  assert.equal(serializedMsgs.includes("com.apple.TextEdit"), false);
  assert.equal(serializedMsgs.includes("com.example.BetaSecretApp"), false);
  for (const m of postedMessages) {
    assert.equal(m.type, "cua:preview-status");
    assert.ok(["ready", "state", "frame"].includes(m.phase));
  }
});

test("P0-2 metrics snapshot immutability, zero sensitive leaks, and read-only PreviewStreamManager live-stream matching", async () => {
  const { ActionMetricsRegistry, ACTION_METRIC_UNKNOWN_REASONS } = await import(
    "../src/action-metrics.mjs"
  );

  // 1. Snapshot deep immutability & backward compatibility
  let fakeStaleCount = 2;
  const metrics = new ActionMetricsRegistry({
    brokerBootId: "boot-p02-1",
    getStaleRefCount: () => fakeStaleCount,
  });
  metrics.recordDispatchAttempt({ targetKnown: true, hasLiveStream: true });
  metrics.recordDispatchAttempt({ targetKnown: false, hasLiveStream: false });
  metrics.recordPostActionWait(12);
  metrics.recordTransitionRetrySleep(40);
  metrics.recordReadbackRetryRead(15);
  metrics.recordActionE2e(85);
  metrics.recordSameWindowReject({ code: "UNPROVEN_SAME_WINDOW" });
  metrics.recordVerify({
    durationMs: 18,
    samples: 1,
    status: "satisfied",
    source: "repl",
  });
  metrics.recordVerify({
    durationMs: 30,
    samples: 2,
    status: "unknown",
    source: "act",
    unknownReason: "unrealized_content",
  });

  const snap1 = metrics.snapshot();
  assert.equal(snap1.brokerBootId, "boot-p02-1");
  assert.equal(snap1.mutationAttempts, 2);
  assert.equal(snap1.liveStreamAtDispatch, 1);
  assert.equal(snap1.noLiveStreamAtDispatch, 1);
  assert.equal(snap1.dispatchTargetUnknown, 1);
  assert.equal(snap1.liveStreamAtDispatch + snap1.noLiveStreamAtDispatch, snap1.mutationAttempts);
  assert.equal(snap1.postActionWaitMs.count, 1);
  assert.equal(snap1.transitionRetrySleepMs.count, 1);
  assert.equal(snap1.readbackRetryReadMs.count, 1);
  assert.equal(snap1.actionE2eMs.count, 1);
  assert.equal(snap1.firstSampleHit, 1);
  assert.deepEqual(snap1.verifyBySource.repl, { calls: 1, firstSampleHit: 1, unknown: 0 });
  assert.deepEqual(snap1.verifyBySource.act, { calls: 1, firstSampleHit: 0, unknown: 1 });
  assert.deepEqual(snap1.verifyBySource.verify_state, { calls: 0, firstSampleHit: 0, unknown: 0 });
  assert.equal(snap1.unknownReasons.unrealized_content, 1);
  assert.equal(Object.keys(snap1.unknownReasons).length, ACTION_METRIC_UNKNOWN_REASONS.length);
  assert.equal(snap1.sameWindowRejectCount, 1);
  assert.equal(snap1.staleRefCount, 2);

  // Mutate every returned container and verify next snapshot is unaffected
  snap1.postActionWaitMs.counts[0] = 999;
  snap1.verifyBySource.repl.calls = 999;
  snap1.unknownReasons.unrealized_content = 999;
  snap1.verifyOutcomeCounts.satisfied = 999;
  fakeStaleCount = 5;
  const snap2 = metrics.snapshot();
  assert.equal(snap2.postActionWaitMs.counts[0], 0);
  assert.equal(snap2.verifyBySource.repl.calls, 1);
  assert.equal(snap2.unknownReasons.unrealized_content, 1);
  assert.equal(snap2.verifyOutcomeCounts.satisfied, 1);
  assert.equal(snap2.staleRefCount, 5);

  // 2. PreviewStreamManager.hasLiveStreamForTarget pure read-only coverage rules
  let startStreamCalls = 0;
  let jpegCaptureCalls = 0;
  const mgr = new PreviewStreamManager({
    brokerBootId: "boot-live-cov",
    desktopHelperClient: {
      getDiagnostics: () => ({
        available: true,
        videoAvailable: true,
        capabilities: { screenRecordingPreflight: true },
      }),
      startStream: async () => {
        startStreamCalls += 1;
        return { streamId: startStreamCalls };
      },
      stopStream: async () => {},
      captureWindowJpeg: async () => {
        jpegCaptureCalls += 1;
        return null;
      },
    },
    wsHub: {
      issueTicket: ({ viewId, targetKey, streamId }) => `${viewId}:${targetKey}:${streamId}`,
      disconnectSubscriber() {},
      markDecodeReady() {},
      markAwaitIdr() {},
      sendPacket() {},
      getSubscribersForTarget: () => [],
    },
  });

  const g1 = mgr.syncActiveGeometry({
    pid: 4100,
    processToken: "4100:t1",
    windowId: 801,
    windowBoundsPt: { x: 10, y: 10, width: 600, height: 400 },
    previewContentRectPt: { x: 0, y: 0, width: 600, height: 400 },
    previewPixelSize: { width: 600, height: 400 },
    jxaTrusted: true,
  });
  // Before subscribing, no live stream exists
  assert.equal(
    mgr.hasLiveStreamForTarget({ pid: 4100, processToken: "4100:t1", windowId: 801 }),
    false
  );
  assert.equal(startStreamCalls, 0);
  assert.equal(jpegCaptureCalls, 0);

  const sub = await mgr.subscribe({
    viewId: "view-cov",
    targetKey: g1.targetKey,
    scopeId: "paseo:s1",
  });
  assert.equal(sub.mode, "probe");
  assert.equal(startStreamCalls, 1);

  // Newly subscribed probe view must NOT count as an active live H.264 stream
  assert.equal(
    mgr.hasLiveStreamForTarget({ pid: 4100, processToken: "4100:t1", windowId: 801 }),
    false
  );

  const emitConfigForCov = (generation) => {
    const cfgPayload = Buffer.from(
      JSON.stringify({
        codec: "avc1.42c01f",
        codedWidth: 600,
        codedHeight: 400,
        avcC: buildSampleAvcC().avcC.toString("base64"),
        targetKey: g1.targetKey,
        geometryRev: g1.geometryRev,
      })
    );
    mgr.handleVideoPacket({
      type: VIDEO_PACKET_TYPE.CONFIG,
      flags: 0,
      streamId: 1,
      generation,
      seq: 0,
      ptsUs: BigInt(100 * generation),
      durationUs: 0,
      payload: cfgPayload,
      rawPacket: encodeVideoPacket({
        type: VIDEO_PACKET_TYPE.CONFIG,
        streamId: 1,
        generation,
        ptsUs: BigInt(100 * generation),
        payload: cfgPayload,
      }),
    });
  };

  emitConfigForCov(1);
  await mgr.handleControl({
    viewId: "view-cov",
    scopeId: "paseo:s1",
    action: "rendered",
    streamId: 1,
    subscriptionId: sub.subscriptionId,
    generation: 1,
    seq: 1,
  });

  // Pure read-only match for exact (pid, processToken, windowId) once generation=1 H.264 rendered
  assert.equal(
    mgr.hasLiveStreamForTarget({ pid: 4100, processToken: "4100:t1", windowId: 801 }),
    true
  );

  // Cross-scope and unscoped operations against scoped viewId are rejected with VIEW_SCOPE_MISMATCH
  const wrongSub = await mgr.subscribe({
    viewId: "view-cov",
    targetKey: g1.targetKey,
    scopeId: "paseo:s2",
  });
  assert.equal(wrongSub.ok, false);
  assert.equal(wrongSub.statusCode, 403);
  assert.equal(wrongSub.code, "VIEW_SCOPE_MISMATCH");

  const unscopedSub = await mgr.subscribe({
    viewId: "view-cov",
    targetKey: g1.targetKey,
    scopeId: null,
  });
  assert.equal(unscopedSub.statusCode, 403);
  assert.equal(unscopedSub.code, "VIEW_SCOPE_MISMATCH");

  const wrongCtrl = await mgr.handleControl({
    viewId: "view-cov",
    scopeId: "paseo:s2",
    action: "fallback",
    reason: "spoof",
  });
  assert.equal(wrongCtrl.statusCode, 403);
  assert.equal(wrongCtrl.code, "VIEW_SCOPE_MISMATCH");

  const wrongCtrlUnsub = await mgr.handleControl({
    viewId: "view-cov",
    scopeId: "paseo:s2",
    action: "unsubscribe",
  });
  assert.equal(wrongCtrlUnsub.statusCode, 403);
  assert.equal(wrongCtrlUnsub.code, "VIEW_SCOPE_MISMATCH");

  const wrongUnsub = await mgr.unsubscribeView("view-cov", { scopeId: "paseo:s2" });
  assert.equal(wrongUnsub, false);

  const wrongFrameRef = mgr.validateH264FrameRef(
    { transport: "h264", targetKey: g1.targetKey, streamId: 1, generation: 1, viewId: "view-cov" },
    { scopeId: "paseo:s2" }
  );
  assert.equal(wrongFrameRef.ok, false);
  assert.equal(wrongFrameRef.reason, "h264_view_scope_mismatch");

  // Omitted scopeId defaults strictly to null (unscoped) and rejects scoped view unless allowAnyScope=true
  const omittedScopeRef = mgr.validateH264FrameRef({
    transport: "h264",
    targetKey: g1.targetKey,
    streamId: 1,
    generation: 1,
    viewId: "view-cov",
  });
  assert.equal(omittedScopeRef.ok, false);
  assert.equal(omittedScopeRef.reason, "h264_view_scope_mismatch");
  const allowAnyRef = mgr.validateH264FrameRef(
    { transport: "h264", targetKey: g1.targetKey, streamId: 1, generation: 1, viewId: "view-cov" },
    { allowAnyScope: true }
  );
  assert.equal(allowAnyRef.ok, true);
  assert.equal(await mgr.unsubscribeView("view-cov"), false);

  assert.equal(
    mgr.hasLiveStreamForTarget({ pid: 4100, processToken: "4100:t1", windowId: 801 }),
    true
  );

  // New stream generation invalidates previous view generation until view renders gen=2
  emitConfigForCov(2);
  assert.equal(
    mgr.hasLiveStreamForTarget({ pid: 4100, processToken: "4100:t1", windowId: 801 }),
    false
  );
  await mgr.handleControl({
    viewId: "view-cov",
    scopeId: "paseo:s1",
    action: "rendered",
    streamId: 1,
    subscriptionId: sub.subscriptionId,
    generation: 2,
    seq: 2,
  });
  assert.equal(
    mgr.hasLiveStreamForTarget({ pid: 4100, processToken: "4100:t1", windowId: 801 }),
    true
  );
  // Same PID, different WID -> false
  assert.equal(
    mgr.hasLiveStreamForTarget({ pid: 4100, processToken: "4100:t1", windowId: 802 }),
    false
  );
  // Different processToken -> false
  assert.equal(
    mgr.hasLiveStreamForTarget({ pid: 4100, processToken: "4100:t2", windowId: 801 }),
    false
  );
  // Paused stream -> false; unpaused -> true
  mgr.setTargetStreamPaused(g1.targetKey, true, "minimized");
  assert.equal(
    mgr.hasLiveStreamForTarget({ pid: 4100, processToken: "4100:t1", windowId: 801 }),
    false
  );
  mgr.setTargetStreamPaused(g1.targetKey, false);
  assert.equal(
    mgr.hasLiveStreamForTarget({ pid: 4100, processToken: "4100:t1", windowId: 801 }),
    true
  );

  // Generation change (new pid reuses windowId 801) invalidates prior target generation
  mgr.syncActiveGeometry({
    pid: 4200,
    processToken: "4200:t1",
    windowId: 801,
    windowBoundsPt: { x: 20, y: 20, width: 600, height: 400 },
    previewContentRectPt: { x: 0, y: 0, width: 600, height: 400 },
    previewPixelSize: { width: 600, height: 400 },
    jxaTrusted: true,
  });
  assert.equal(
    mgr.hasLiveStreamForTarget({ pid: 4100, processToken: "4100:t1", windowId: 801 }),
    false
  );

  // Unsubscribe moves target to JPEG/warm-hold without active viewer -> false
  await mgr.unsubscribeView("view-cov", { scopeId: "paseo:s1" });
  assert.equal(
    mgr.hasLiveStreamForTarget({ pid: 4100, processToken: "4100:t1", windowId: 801 }),
    false
  );
  assert.equal(startStreamCalls, 1, "hasLiveStreamForTarget must never start streams");
  assert.equal(jpegCaptureCalls, 0, "hasLiveStreamForTarget must never capture JPEGs");

  // Explicit allowAnyScope=true permits internal cleanup of a scoped view
  await mgr.subscribe({ viewId: "view-any", targetKey: g1.targetKey, scopeId: "paseo:s-any" });
  assert.equal(await mgr.unsubscribeView("view-any"), false);
  assert.equal(await mgr.unsubscribeView("view-any", { allowAnyScope: true }), true);
  await mgr.closeAll();
});

test("P0 video lifecycle: pending startStream races and old WS tickets/closures cannot affect replacement views", async () => {
  // 1. Deferred startStream resolution & rejection after unsubscribe + cross-scope viewId reuse
  const deferredStarts = new Map();
  let nextStreamId = 10;
  let warmStops = 0;
  const stoppedStreamIds = [];
  const raceMgr = new PreviewStreamManager({
    brokerBootId: "boot-race",
    warmHoldMs: 40,
    firstFrameTimeoutMs: 40,
    desktopHelperClient: {
      getDiagnostics: () => ({
        available: true,
        videoAvailable: true,
        capabilities: { screenRecordingPreflight: true },
      }),
      startStream: ({ targetKey }) =>
        new Promise((resolve, reject) => {
          const entry = deferredStarts.get(targetKey);
          if (entry?.deferred) {
            entry.resolve = resolve;
            entry.reject = reject;
            return;
          }
          resolve({ streamId: nextStreamId++ });
        }),
      stopStream: async (id) => {
        warmStops += 1;
        stoppedStreamIds.push(id);
      },
      captureWindowJpeg: async () => null,
    },
    wsHub: {
      issueTicket: ({ viewId, targetKey, streamId, subscriptionId }) =>
        `${viewId}:${targetKey}:${streamId}:${subscriptionId}`,
      revokeTicketsForView() {},
      disconnectSubscriber() {},
      markDecodeReady() {},
      markAwaitIdr() {},
      sendPacket() {},
      getSubscribersForTarget: () => [],
    },
  });

  const g1 = raceMgr.syncActiveGeometry({
    pid: 5100,
    processToken: "5100:t1",
    windowId: 901,
    windowBoundsPt: { x: 0, y: 0, width: 800, height: 600 },
    jxaTrusted: true,
  });
  const g2 = raceMgr.syncActiveGeometry({
    pid: 5200,
    processToken: "5200:t1",
    windowId: 902,
    windowBoundsPt: { x: 0, y: 0, width: 800, height: 600 },
    jxaTrusted: true,
  });
  const g3 = raceMgr.syncActiveGeometry({
    pid: 5300,
    processToken: "5300:t1",
    windowId: 903,
    windowBoundsPt: { x: 0, y: 0, width: 800, height: 600 },
    jxaTrusted: true,
  });
  deferredStarts.set(g1.targetKey, { deferred: true });
  deferredStarts.set(g3.targetKey, { deferred: true });

  const subRaceA = raceMgr.subscribe({ viewId: "v-race", targetKey: g1.targetKey, scopeId: "paseo:A" });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(await raceMgr.unsubscribeView("v-race", { scopeId: "paseo:A" }), true);

  // Scope B reuses "v-race" on g2 and establishes live H.264 before Scope A's startStream resolves
  const subRaceB = await raceMgr.subscribe({
    viewId: "v-race",
    targetKey: g2.targetKey,
    scopeId: "paseo:B",
  });
  assert.equal(subRaceB.mode, "probe");
  const feedH264Rendered = async (mgrInst, viewId, scopeId, streamId, geom, subscriptionId) => {
    const cfg = Buffer.from(
      JSON.stringify({
        codec: "avc1.42c01f",
        codedWidth: 800,
        codedHeight: 600,
        avcC: buildSampleAvcC().avcC.toString("base64"),
        targetKey: geom.targetKey,
        geometryRev: geom.geometryRev,
      })
    );
    mgrInst.handleVideoPacket({
      type: VIDEO_PACKET_TYPE.CONFIG,
      flags: 0,
      streamId,
      generation: 1,
      seq: 0,
      ptsUs: 100n,
      durationUs: 0,
      payload: cfg,
      rawPacket: encodeVideoPacket({
        type: VIDEO_PACKET_TYPE.CONFIG,
        streamId,
        generation: 1,
        ptsUs: 100n,
        payload: cfg,
      }),
    });
    await mgrInst.handleControl({
      viewId,
      scopeId,
      action: "rendered",
      streamId,
      subscriptionId,
      generation: 1,
      seq: 1,
    });
  };
  await feedH264Rendered(raceMgr, "v-race", "paseo:B", subRaceB.streamId, g2, subRaceB.subscriptionId);
  assert.equal(
    raceMgr.hasLiveStreamForTarget({ pid: 5200, processToken: "5200:t1", windowId: 902 }),
    true
  );

  // Resolve Scope A's deferred startStream -> aborted cleanly without touching Scope B or firing Scope A's timer
  deferredStarts.get(g1.targetKey).resolve({ streamId: 999 });
  const raceResultA = await subRaceA;
  assert.equal(raceResultA.reason, "subscription_superseded");
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(raceMgr.getViewDiagnostics()["v-race"]?.mode, "h264");
  assert.equal(raceMgr.getViewDiagnostics()["v-race"]?.targetKey, g2.targetKey);
  assert.equal(
    raceMgr.hasLiveStreamForTarget({ pid: 5200, processToken: "5200:t1", windowId: 902 }),
    true
  );
  assert.ok(warmStops >= 1, "Orphaned deferred stream stops cleanly after warmHoldMs");

  // Deferred startStream rejection after unsubscribe + B reuse does not corrupt Scope B's view
  const subRejectA2 = raceMgr.subscribe({ viewId: "v-race2", targetKey: g3.targetKey, scopeId: "paseo:A" });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(await raceMgr.unsubscribeView("v-race2", { scopeId: "paseo:A" }), true);
  const subRaceB2 = await raceMgr.subscribe({
    viewId: "v-race2",
    targetKey: g2.targetKey,
    scopeId: "paseo:B",
  });
  await feedH264Rendered(raceMgr, "v-race2", "paseo:B", subRaceB2.streamId, g2, subRaceB2.subscriptionId);
  deferredStarts.get(g3.targetKey).reject(new Error("helper_boom"));
  const rejectResult = await subRejectA2;
  assert.equal(rejectResult.reason, "helper_boom");
  assert.equal(raceMgr.getViewDiagnostics()["v-race2"]?.mode, "h264");

  // Same-target shared startingPromise: A unsubscribes and B attaches before startup resolves;
  // A's superseded continuation must NOT schedule a warm-hold cleanup that kills B's stream.
  const gShared = raceMgr.syncActiveGeometry({
    pid: 5400,
    processToken: "5400:t1",
    windowId: 904,
    windowBoundsPt: { x: 0, y: 0, width: 800, height: 600 },
    jxaTrusted: true,
  });
  deferredStarts.set(gShared.targetKey, { deferred: true });
  const sharedSubA = raceMgr.subscribe({
    viewId: "v-shared-A",
    targetKey: gShared.targetKey,
    scopeId: "paseo:A",
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(await raceMgr.unsubscribeView("v-shared-A", { scopeId: "paseo:A" }), true);

  const sharedSubB = raceMgr.subscribe({
    viewId: "v-shared-B",
    targetKey: gShared.targetKey,
    scopeId: "paseo:B",
  });
  deferredStarts.get(gShared.targetKey).resolve({ streamId: 777 });
  const [sharedResA, sharedResB] = await Promise.all([sharedSubA, sharedSubB]);
  assert.equal(sharedResA.reason, "subscription_superseded");
  assert.equal(sharedResB.mode, "probe");
  assert.equal(sharedResB.streamId, 777);
  await feedH264Rendered(raceMgr, "v-shared-B", "paseo:B", 777, gShared, sharedResB.subscriptionId);
  await new Promise((r) => setTimeout(r, 90));
  assert.equal(stoppedStreamIds.includes(777), false);
  assert.equal(raceMgr.getViewDiagnostics()["v-shared-B"]?.mode, "h264");
  assert.equal(
    raceMgr.hasLiveStreamForTarget({ pid: 5400, processToken: "5400:t1", windowId: 904 }),
    true
  );

  await raceMgr.closeAll();

  // 2. Real VideoWebSocketHub revokes unused tickets on unsubscribe and ignores stale subscriptionId callbacks
  let port = 0;
  let wsMgr;
  const connectedSubs = [];
  let keyframeReqCount = 0;
  const wsHub = new VideoWebSocketHub({
    brokerBootId: "boot-ticket",
    getPort: () => port,
    onSubscriberConnected: (sub) => {
      connectedSubs.push(sub);
      wsMgr?.onWsSubscriberConnected(sub);
    },
    onSubscriberClosed: (sub, reason) => wsMgr?.onWsSubscriberClosed(sub, reason),
    onSubscriberNeedIdr: (sub) => wsMgr?.onWsSubscriberNeedIdr(sub),
  });
  wsMgr = new PreviewStreamManager({
    brokerBootId: "boot-ticket",
    wsHub,
    warmHoldMs: 500,
    desktopHelperClient: {
      getDiagnostics: () => ({
        available: true,
        videoAvailable: true,
        capabilities: { screenRecordingPreflight: true },
      }),
      startStream: async () => ({ streamId: 77 }),
      stopStream: async () => {},
      requestKeyframe: async () => {
        keyframeReqCount += 1;
      },
      captureWindowJpeg: async () => null,
    },
  });
  const server = http.createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });
  wsHub.attach(server);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  port = server.address().port;

  try {
    const gWs = wsMgr.syncActiveGeometry({
      pid: 6100,
      processToken: "6100:t1",
      windowId: 910,
      windowBoundsPt: { x: 0, y: 0, width: 800, height: 600 },
      jxaTrusted: true,
    });

    // Unused ticket revoked immediately upon unsubscribeView
    const subUnused = await wsMgr.subscribe({
      viewId: "v-ws-revoked",
      targetKey: gWs.targetKey,
      scopeId: "paseo:A",
    });
    assert.equal(await wsMgr.unsubscribeView("v-ws-revoked", { scopeId: "paseo:A" }), true);
    const revokedConn = await new WsTestClient(port, subUnused.wsPath).connect();
    assert.equal(revokedConn.upgraded, false, "Unused ticket must be rejected after unsubscribe");

    // Same-target viewId replacement ignores stale subscriptionId close/connected/needIdr callbacks
    const subA = await wsMgr.subscribe({
      viewId: "v-ws-reuse",
      targetKey: gWs.targetKey,
      scopeId: "paseo:A",
    });
    const wsA = new WsTestClient(port, subA.wsPath);
    const upA = await wsA.connect();
    assert.equal(upA.upgraded, true);
    const capturedSubA = connectedSubs.at(-1);
    assert.ok(capturedSubA?.subscriptionId);

    assert.equal(await wsMgr.unsubscribeView("v-ws-reuse", { scopeId: "paseo:A" }), true);
    const subB = await wsMgr.subscribe({
      viewId: "v-ws-reuse",
      targetKey: gWs.targetKey,
      scopeId: "paseo:B",
    });
    const wsB = new WsTestClient(port, subB.wsPath);
    const upB = await wsB.connect();
    assert.equal(upB.upgraded, true);
    await feedH264Rendered(wsMgr, "v-ws-reuse", "paseo:B", subB.streamId, gWs, subB.subscriptionId);
    assert.equal(wsMgr.getViewDiagnostics()["v-ws-reuse"]?.mode, "h264");

    // Stale callbacks for capturedSubA must NOT degrade or affect Scope B's replacement view
    wsMgr.onWsSubscriberClosed(capturedSubA, "delayed_old_socket_close");
    await wsMgr.onWsSubscriberNeedIdr(capturedSubA);
    assert.equal(keyframeReqCount, 0);
    wsMgr.onWsSubscriberConnected(capturedSubA);
    assert.equal(wsMgr.getViewDiagnostics()["v-ws-reuse"]?.mode, "h264");
    assert.equal(
      wsMgr.hasLiveStreamForTarget({ pid: 6100, processToken: "6100:t1", windowId: 910 }),
      true
    );
    wsA.close();
    wsB.close();
  } finally {
    await wsMgr.closeAll();
    wsHub.closeAll();
    await new Promise((r) => server.close(r));
  }
});

test("PreviewStreamManager enforces HTTP subscriptionId fencing, same-target JPEG eviction, and concurrent capacity limit", async () => {
  const stoppedStreamIds = [];
  let nextStreamId = 100;
  const deferredStops = new Map();
  const mgr = new PreviewStreamManager({
    brokerBootId: "boot-races",
    maxActiveTargets: 1,
    warmHoldMs: 40,
    firstFrameTimeoutMs: 500,
    wsHub: {
      issueTicket: ({ viewId, targetKey, streamId, subscriptionId }) =>
        `t-${viewId}-${targetKey}-${streamId}-${subscriptionId}`,
      revokeTicketsForView() {},
      disconnectSubscriber() {},
      markDecodeReady() {},
      markAwaitIdr() {},
      broadcastPacket() {},
      getSubscribersForTarget: () => [],
      sendPacket() {},
    },
    desktopHelperClient: {
      getDiagnostics: () => ({
        available: true,
        videoAvailable: true,
        capabilities: { screenRecordingPreflight: true },
      }),
      startStream: async () => ({ streamId: ++nextStreamId }),
      stopStream: async (streamId) => {
        stoppedStreamIds.push(streamId);
        const def = deferredStops.get(streamId);
        if (def) {
          await def.promise;
        }
      },
      requestKeyframe: async () => {},
      captureWindowJpeg: async () => null,
    },
  });

  const g1 = mgr.syncActiveGeometry({
    pid: 7100,
    processToken: "7100:t1",
    windowId: 101,
    windowBoundsPt: { x: 0, y: 0, width: 800, height: 600 },
    jxaTrusted: true,
  });
  const g2 = mgr.syncActiveGeometry({
    pid: 7200,
    processToken: "7200:t1",
    windowId: 202,
    windowBoundsPt: { x: 0, y: 0, width: 800, height: 600 },
    jxaTrusted: true,
  });
  const g3 = mgr.syncActiveGeometry({
    pid: 7300,
    processToken: "7300:t1",
    windowId: 303,
    windowBoundsPt: { x: 0, y: 0, width: 800, height: 600 },
    jxaTrusted: true,
  });

  try {
    // 1. Late HTTP unsubscribe & rendered with stale subscriptionId must NOT destroy or mutate a newer subscription
    const sub1 = await mgr.subscribe({
      viewId: "v-order",
      targetKey: g1.targetKey,
      scopeId: "paseo:A",
    });
    assert.equal(sub1.mode, "probe");
    assert.ok(sub1.subscriptionId);

    const sub2 = await mgr.subscribe({
      viewId: "v-order",
      targetKey: g1.targetKey,
      scopeId: "paseo:A",
    });
    assert.equal(sub2.mode, "probe");
    assert.ok(sub2.subscriptionId > sub1.subscriptionId);

    const staleUnsub = await mgr.handleControl({
      viewId: "v-order",
      scopeId: "paseo:A",
      action: "unsubscribe",
      subscriptionId: sub1.subscriptionId,
      reason: "late_pane_hidden",
    });
    assert.equal(staleUnsub.ok, false);
    assert.equal(staleUnsub.reason, "stale_subscription_id");
    assert.equal(mgr.getViewDiagnostics()["v-order"]?.mode, "probe");

    // Missing subscriptionId on unsubscribe after resubscribe must ALSO be rejected
    const missingSubIdUnsub = await mgr.handleControl({
      viewId: "v-order",
      scopeId: "paseo:A",
      action: "unsubscribe",
      reason: "legacy_missing_sub_id",
    });
    assert.equal(missingSubIdUnsub.ok, false);
    assert.equal(missingSubIdUnsub.reason, "stale_subscription_id");
    assert.equal(mgr.getViewDiagnostics()["v-order"]?.mode, "probe");

    // Even after unsubscribeView deletes a view and the same viewId is reused,
    // any control request without subscriptionId (e.g. stale rendered / unsubscribe) MUST be rejected!
    assert.equal(await mgr.unsubscribeView("v-order", { scopeId: "paseo:A", subscriptionId: sub2.subscriptionId }), true);
    const subReused = await mgr.subscribe({
      viewId: "v-order",
      targetKey: g1.targetKey,
      scopeId: "paseo:A",
    });
    assert.equal(subReused.mode, "probe");
    assert.ok(subReused.subscriptionId > sub2.subscriptionId);
    for (const missingAction of ["rendered", "decode_ready", "need_idr", "fallback", "unsubscribe"]) {
      const missingCtrl = await mgr.handleControl({
        viewId: "v-order",
        scopeId: "paseo:A",
        action: missingAction,
        streamId: subReused.streamId,
        generation: 1,
        seq: 1,
      });
      assert.equal(missingCtrl.ok, false, `Missing subscriptionId must fail for reused viewId action=${missingAction}`);
      assert.equal(missingCtrl.reason, "stale_subscription_id");
    }
    assert.equal(mgr.getViewDiagnostics()["v-order"]?.mode, "probe");

    const staleRendered = await mgr.handleControl({
      viewId: "v-order",
      scopeId: "paseo:A",
      action: "rendered",
      streamId: sub1.streamId,
      subscriptionId: sub1.subscriptionId,
      generation: 1,
      seq: 1,
    });
    assert.equal(staleRendered.ok, false);
    assert.equal(staleRendered.reason, "stale_subscription_id");
    assert.equal(mgr.getViewDiagnostics()["v-order"]?.mode, "probe");

    const freshRendered = await mgr.handleControl({
      viewId: "v-order",
      scopeId: "paseo:A",
      action: "rendered",
      streamId: subReused.streamId,
      subscriptionId: subReused.subscriptionId,
      generation: 1,
      seq: 2,
    });
    assert.equal(freshRendered.ok, true);
    assert.equal(mgr.getViewDiagnostics()["v-order"]?.mode, "h264");

    // 2. Same-target JPEG downgrade detaches H.264 membership, stops stream after warmHoldMs, and frees capacity
    const downgrade = await mgr.subscribe({
      viewId: "v-order",
      targetKey: g1.targetKey,
      scopeId: "paseo:A",
      supportsWebCodecs: false,
      webCodecsReason: "webcodecs_unavailable",
    });
    assert.equal(downgrade.mode, "jpeg");
    assert.equal(mgr.getViewDiagnostics()["v-order"]?.mode, "jpeg");
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(stoppedStreamIds.includes(subReused.streamId), true, "Downgraded H.264 stream must stop after warmHoldMs");

    // New target g2 can now subscribe cleanly without hitting max_streams_reached
    const subG2 = await mgr.subscribe({
      viewId: "v-cap-1",
      targetKey: g2.targetKey,
      scopeId: "paseo:B",
    });
    assert.equal(subG2.mode, "probe");
    assert.equal(await mgr.unsubscribeView("v-cap-1", { scopeId: "paseo:B" }), true);

    // 3. Concurrent eviction race: while A awaits deferred stopStream(g2), B takes the single slot for g3;
    // A must re-check capacity and return max_streams_reached (active streams stay <= 1).
    let releaseStop;
    deferredStops.set(subG2.streamId, {
      promise: new Promise((resolve) => {
        releaseStop = resolve;
      }),
    });

    const raceA = mgr.subscribe({
      viewId: "v-race-A",
      targetKey: g1.targetKey,
      scopeId: "paseo:A",
    });
    await new Promise((r) => setTimeout(r, 10));

    const raceB = await mgr.subscribe({
      viewId: "v-race-B",
      targetKey: g3.targetKey,
      scopeId: "paseo:B",
    });
    assert.equal(raceB.mode, "probe");

    releaseStop();
    const resA = await raceA;
    assert.equal(resA.mode, "jpeg");
    assert.equal(resA.reason, "max_streams_reached");
    assert.equal(mgr.getViewDiagnostics()["v-race-B"]?.mode, "probe");
    assert.equal(mgr.getViewDiagnostics()["v-race-A"]?.mode, "jpeg");
    const cfg3 = Buffer.from(
      JSON.stringify({
        codec: "avc1.42c01f",
        codedWidth: 800,
        codedHeight: 600,
        avcC: buildSampleAvcC().avcC.toString("base64"),
        targetKey: g3.targetKey,
        geometryRev: g3.geometryRev,
      })
    );
    mgr.handleVideoPacket({
      type: VIDEO_PACKET_TYPE.CONFIG,
      flags: 0,
      streamId: raceB.streamId,
      generation: 1,
      seq: 0,
      ptsUs: 100n,
      durationUs: 0,
      payload: cfg3,
      rawPacket: encodeVideoPacket({
        type: VIDEO_PACKET_TYPE.CONFIG,
        streamId: raceB.streamId,
        generation: 1,
        ptsUs: 100n,
        payload: cfg3,
      }),
    });
    const renderedB = await mgr.handleControl({
      viewId: "v-race-B",
      scopeId: "paseo:B",
      action: "rendered",
      streamId: raceB.streamId,
      subscriptionId: raceB.subscriptionId,
      generation: 1,
      seq: 1,
    });
    assert.equal(renderedB.ok, true);
    assert.equal(
      mgr.hasLiveStreamForTarget({ pid: 7300, processToken: "7300:t1", windowId: 303 }),
      true
    );
    assert.equal(
      mgr.hasLiveStreamForTarget({ pid: 7100, processToken: "7100:t1", windowId: 101 }),
      false
    );
  } finally {
    await mgr.closeAll();
  }
});

test("R2-011 late start ownership: reclaim once, never stop adopted or reconnected streams", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const servers = new Map();
  const writes = [];
  let control;
  t.mock.method(net, "createServer", (accept) => Object.assign(new EventEmitter(), {
    listen(file, ready) { servers.set(file, accept); ready(); },
    close(done) { done(); },
  }));
  const reply = (socket, id, result) => socket.emit("data",
    JSON.stringify({ type: "reply", id, ok: true, result }) + "\n");
  const client = new DesktopHelperClient({
    launchFn({ socketPath, authToken, brokerBootId }) {
      control = Object.assign(new EventEmitter(), {
        setEncoding() {},
        destroy() { this.destroyed = true; },
        write(line) {
          const req = JSON.parse(line);
          writes.push(req);
          if (req.op !== "start") reply(this, req.id, { stopped: true });
        },
      });
      servers.get(socketPath)(control);
      control.emit("data", JSON.stringify({ type: "hello", authToken, brokerBootId }) + "\n");
    },
  });
  const getDiag = client.getDiagnostics.bind(client);
  client.getDiagnostics = () => ({ ...getDiag(), videoAvailable: true,
    capabilities: { screenRecordingPreflight: true } });
  const mgr = new PreviewStreamManager({
    brokerBootId: "test", desktopHelperClient: client, firstFrameTimeoutMs: 1_000_000,
    wsHub: { issueTicket: () => "test", disconnectSubscriber() {}, revokeTicketsForView() {} },
  });
  client.onCapabilitiesChanged = () => mgr.bumpCapabilityEpoch();
  t.after(async () => { await mgr.closeAll(); await client.close(); });
  const setup = (wid) => mgr.syncActiveGeometry({
    pid: 42, windowId: wid, processToken: "42:1", jxaTrusted: true,
    windowBoundsPt: { x: 0, y: 0, width: 640, height: 480 },
  }).targetKey;
  const targetKey = setup(11);
  const subscribe = (key = targetKey) => mgr.subscribe({ viewId: "v" + key, targetKey: key });
  const stops = () => writes.filter((r) => r.op === "stop").map((r) => r.params.streamId);
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  const expire = async (key) => {
    const attempt = subscribe(key);
    const req = writes.at(-1);
    assert.equal(req.op, "start");
    t.mock.timers.tick(4001);
    const result = await attempt;
    assert.equal(result.mode, "jpeg");
    assert.match(result.reason, /timed out/);
    return req.id;
  };
  await client.start();
  const late = await expire();
  reply(control, late, { streamId: 7 });
  reply(control, late, { streamId: 7 });
  await flush();
  assert.deepEqual(stops(), [7]);

  const expiredAgain = await expire();
  const retry = subscribe();
  reply(control, writes.at(-1).id, { streamId: 8 });
  reply(control, expiredAgain, { streamId: 8 });
  assert.equal((await retry).mode, "probe");
  await flush();
  assert.deepEqual(stops(), [7]);

  const stale = await expire(setup(22));
  const oldSocket = control;
  oldSocket.emit("close");
  await client.start();
  const fresh = subscribe();
  const latest = writes.at(-1);
  assert.equal(latest.op, "start");
  assert.equal(latest.params.targetKey, targetKey);
  reply(oldSocket, latest.id, { streamId: 98 });
  reply(control, latest.id, { streamId: 8 });
  reply(control, stale, { streamId: 42 });
  assert.equal((await fresh).streamId, 8);
  await mgr.handleHelperStreamStatus({ targetKey, streamId: 99, state: "window_closed" });
  await flush();
  assert.deepEqual(stops(), [7]);

  // Saturation cannot evict evidence for the oldest outstanding start.
  const oldest = await expire(setup(33));
  for (let i = 1; i < 32; i++) await expire(setup(33));
  const count = writes.length;
  const saturated = await subscribe(setup(33));
  assert.equal(saturated.mode, "jpeg");
  assert.equal(writes.length, count);
  reply(control, oldest, { streamId: 90 });
  await flush();
  assert.deepEqual(stops(), [7, 90]);
  const next = subscribe(setup(33));
  reply(control, writes.at(-1).id, { streamId: 91 });
  assert.equal((await next).mode, "probe");
});
