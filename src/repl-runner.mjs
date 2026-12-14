import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { existsSync, statSync } from "node:fs";
import {
  buildActionReceipt,
  extractReusableQueryTerm,
  normalizeToReceiptV1,
} from "./action-receipt.mjs";
import { attachDeliveryReceipt } from "./action-executor.mjs";
import { isWriteOutcomeUnknown } from "./ax-bridge.mjs";
import { extractResultImage, extractResultText } from "./background-policy.mjs";
import { verifyWindowState } from "./state-verifier.mjs";
import {
  REPL_MAX_BINDINGS_BYTES,
  REPL_MAX_CALLS_PER_RUN,
  REPL_MAX_LINE_BYTES,
  REPL_MAX_SOURCE_BYTES,
  SCRIPT_RUNNER_APP_PATH,
  SCRIPT_RUNNER_BIN_PATH,
  isLocalHttpPreviewHost,
  isStrictlyReadOnlyToolCall,
} from "./constants.mjs";
import { verifyNativeAppBundle } from "./native-distribution.mjs";
import {
  DEFAULT_REPL_TIMEOUT_MS,
  MAX_REPL_TIMEOUT_MS,
  REPL_ALLOWED_OPS,
  buildBrokerToolCallForReplOp,
  formatAppsForRepl,
  getReplToolDefinitions,
  truncateMcpResultTo256KiB,
} from "./repl-schema.mjs";
import { isTakeoverAbortedError } from "./takeover-controller.mjs";

function extractImagesFromResult(result) {
  if (!Array.isArray(result?.content)) return [];
  return result.content
    .filter((item) => item?.type === "image" && typeof item.data === "string")
    .map((item) => ({
      mimeType: item.mimeType || "image/jpeg",
      data: item.data,
    }));
}

function classifyToolErrorCode(text) {
  const m = /^\[([A-Z0-9_]+)\]/u.exec(String(text || "").trim());
  return m ? m[1] : "TOOL_ERROR";
}

function formatWriteUnknownErrorText(message) {
  const raw = String(message || "Write outcome unknown");
  const withAdvice = /观察原窗口，勿重发/u.test(raw) ? raw : `${raw}（观察原窗口，勿重发）`;
  return /^\[WRITE_OUTCOME_UNKNOWN\]/u.test(withAdvice)
    ? `Error: ${withAdvice}`
    : `Error: [WRITE_OUTCOME_UNKNOWN] ${withAdvice}`;
}

function buildWriteUnknownReplResult(
  collectedContent,
  unknownReceipt = null,
  fallbackTarget = null,
  fallbackRoute = null,
  queryTerm = ""
) {
  const v1 = unknownReceipt
    ? normalizeToReceiptV1({
        ...unknownReceipt,
        dispatch: "sent_unknown",
        effect: "not_checked",
        queryTerm: unknownReceipt.next_call?.arguments?.text || queryTerm,
      })
    : buildActionReceipt({
        dispatch: "sent_unknown",
        effect: "not_checked",
        route: fallbackRoute || undefined,
        target: fallbackTarget || undefined,
        queryTerm,
      });
  const clamped = truncateMcpResultTo256KiB({
    content: collectedContent,
    isError: true,
    structuredContent: v1,
  });
  return attachDeliveryReceipt(
    {
      ...clamped,
      deliveryState: "sent_unknown",
      fatal: true,
      code: "WRITE_OUTCOME_UNKNOWN",
    },
    v1
  );
}

function validateBindingsPayload(bindings, sessionData) {
  if (!Array.isArray(bindings)) {
    throw new Error("INVALID_BINDINGS_PAYLOAD");
  }
  const normalizedBindings = [];
  for (const item of bindings) {
    if (!item || typeof item !== "object" || typeof item.name !== "string") continue;
    if (!["var", "let", "const"].includes(item.kind)) continue;
    normalizedBindings.push({
      name: item.name,
      kind: item.kind,
      value: item.value,
    });
  }
  const normalizedSession =
    sessionData && typeof sessionData === "object" && !Array.isArray(sessionData)
      ? sessionData
      : {};
  const totalBytes = Buffer.byteLength(
    JSON.stringify({ bindings: normalizedBindings, session: normalizedSession }),
    "utf8"
  );
  if (totalBytes > REPL_MAX_BINDINGS_BYTES) {
    throw new Error("BINDINGS_SIZE_LIMIT_EXCEEDED: persisted REPL state exceeded 64 KiB limit");
  }
  return { bindings: normalizedBindings, session: normalizedSession };
}

/**
 * Per-connection hardened JavaScript sandbox orchestrator.
 * Spawns a fresh OS Seatbelt (`sandbox_init`) + hardened JSC (`CUAScriptRunner.app`) child
 * per `js` turn, maintains serialized bindings & app handles on the Broker outside `#actionQueue`,
 * and fails closed (`SANDBOX_UNAVAILABLE`) if the native runner or self-check is unavailable.
 */
export class StrictReplSessionManager {
  #broker;
  #sessions = new Map();
  #verifiedCache = null;
  #activeRunCount = 0;
  #runWaiters = [];

  constructor({
    broker,
    scriptRunnerAppPath = SCRIPT_RUNNER_APP_PATH,
    scriptRunnerBinPath = SCRIPT_RUNNER_BIN_PATH,
    verifyRunner = true,
    maxConcurrentRuns = 2,
  } = {}) {
    this.#broker = broker;
    this.scriptRunnerAppPath = scriptRunnerAppPath;
    this.scriptRunnerBinPath = scriptRunnerBinPath;
    this.verifyRunner = verifyRunner;
    this.maxConcurrentRuns = Math.max(1, Number(maxConcurrentRuns) || 2);
  }

  async #acquireRunSlot(signal = null) {
    if (this.#activeRunCount < this.maxConcurrentRuns) {
      this.#activeRunCount += 1;
      return;
    }
    await new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error("CANCELLED"));
        return;
      }
      const entry = { resolve: null, onAbort: null };
      const onAbort = () => {
        const idx = this.#runWaiters.indexOf(entry);
        if (idx >= 0) this.#runWaiters.splice(idx, 1);
        reject(new Error("CANCELLED"));
      };
      entry.onAbort = onAbort;
      entry.resolve = () => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.#runWaiters.push(entry);
    });
  }

  #releaseRunSlot() {
    while (this.#runWaiters.length > 0) {
      const next = this.#runWaiters.shift();
      if (next?.resolve) {
        next.resolve();
        return;
      }
    }
    this.#activeRunCount = Math.max(0, this.#activeRunCount - 1);
  }

  getToolDefinitions({ host = "antigravity" } = {}) {
    return { tools: getReplToolDefinitions({ host }) };
  }

  // A sibling of js/js_reset: no change to the signed JSC bootstrap or persistent bindings.
  async ocr(args, { signal } = {}) {
    return this.#broker.executeToolCall("ocr_window", args, { source: "ai-repl", signal });
  }

  #pruneDisconnectedSessions() {
    const now = Date.now();
    const IDLE_TTL_MS = 30 * 60 * 1000;
    for (const [id, s] of this.#sessions.entries()) {
      if (!s.activeChild && !s.activeAbortController && now - (s.lastUsedAt || 0) > IDLE_TTL_MS) {
        this.#wipeSessionState(s);
        this.#sessions.delete(id);
      }
    }
    while (this.#sessions.size > 16) {
      const oldestEntry = Array.from(this.#sessions.entries()).find(
        ([, s]) => !s.activeChild && !s.activeAbortController
      );
      if (!oldestEntry) break;
      this.#wipeSessionState(oldestEntry[1]);
      this.#sessions.delete(oldestEntry[0]);
    }
  }

  #getOrCreateSession(sessionId) {
    this.#pruneDisconnectedSessions();
    const key = String(sessionId || "default");
    let s = this.#sessions.get(key);
    if (!s) {
      s = {
        sessionId: key,
        coordinateSession: {},
        bindings: [],
        session: {},
        appHandles: new Map(),
        nextHandleSeq: 1,
        docsEmitted: false,
        activeAbortController: null,
        activeChild: null,
        lastUsedAt: Date.now(),
        queue: Promise.resolve(),
      };
      this.#sessions.set(key, s);
    } else {
      s.lastUsedAt = Date.now();
    }
    return s;
  }

  #wipeSessionState(sessionState) {
    sessionState.coordinateSession = {};
    sessionState.bindings = [];
    sessionState.session = {};
    sessionState.appHandles.clear();
    sessionState.docsEmitted = false;
  }

  async #ensureVerifiedRunnerBinary() {
    const binPath = this.scriptRunnerBinPath || SCRIPT_RUNNER_BIN_PATH;
    if (!binPath || !existsSync(binPath)) {
      return {
        ok: false,
        reason: `CUAScriptRunner binary missing at ${binPath}`,
      };
    }

    if (!this.verifyRunner || binPath !== SCRIPT_RUNNER_BIN_PATH) {
      return { ok: true, binPath };
    }

    if (!existsSync(this.scriptRunnerAppPath)) {
      return {
        ok: false,
        reason: `CUAScriptRunner.app bundle missing at ${this.scriptRunnerAppPath}`,
      };
    }

    const st = statSync(binPath);
    if (
      this.#verifiedCache &&
      this.#verifiedCache.binPath === binPath &&
      this.#verifiedCache.mtimeMs === st.mtimeMs &&
      this.#verifiedCache.size === st.size
    ) {
      return this.#verifiedCache.result;
    }

    const check = await verifyNativeAppBundle(this.scriptRunnerAppPath, {
      role: "scriptRunner",
      skipSelfTest: false,
    });
    const res = check.ok
      ? { ok: true, binPath }
      : { ok: false, reason: check.reason || "runner_verification_failed" };
    if (res.ok) {
      this.#verifiedCache = {
        binPath,
        mtimeMs: st.mtimeMs,
        size: st.size,
        result: res,
      };
    }
    return res;
  }

  async reset(sessionId) {
    const session = this.#getOrCreateSession(sessionId);
    if (session.activeAbortController && !session.activeAbortController.signal.aborted) {
      session.activeAbortController.abort(new Error("js_reset"));
    }
    if (session.activeChild && session.activeChild.exitCode === null) {
      try {
        session.activeChild.kill("SIGKILL");
      } catch {}
    }
    const task = session.queue
      .catch(() => {})
      .then(() => {
        this.#wipeSessionState(session);
        return {
          content: [{ type: "text", text: "Computer Use JavaScript session reset" }],
          isError: false,
        };
      });
    session.queue = task.catch(() => {});
    return task;
  }

  async disconnectClientSession(sessionId) {
    const key = String(sessionId || "");
    const session = this.#sessions.get(key);
    if (!session) return;
    session.lastUsedAt = Date.now();
    if (session.activeAbortController && !session.activeAbortController.signal.aborted) {
      session.activeAbortController.abort(new Error("socket_disconnected"));
    }
    if (session.activeChild && session.activeChild.exitCode === null) {
      try {
        session.activeChild.kill("SIGKILL");
      } catch {}
    }
    this.#pruneDisconnectedSessions();
  }

  async closeSession(sessionId) {
    const key = String(sessionId || "");
    const session = this.#sessions.get(key);
    if (!session) return;
    this.#sessions.delete(key);
    if (session.activeAbortController && !session.activeAbortController.signal.aborted) {
      session.activeAbortController.abort(new Error("session_closed"));
    }
    if (session.activeChild && session.activeChild.exitCode === null) {
      try {
        session.activeChild.kill("SIGKILL");
      } catch {}
    }
    this.#wipeSessionState(session);
  }

  async closeAll() {
    const ids = Array.from(this.#sessions.keys());
    for (const id of ids) {
      await this.closeSession(id);
    }
  }

  run(sessionId, params = {}, { signal = null, previewScope = null } = {}) {
    const session = this.#getOrCreateSession(sessionId);
    const effectivePreviewScope = previewScope || params?.previewScope || null;
    const task = session.queue
      .catch(() => {})
      .then(() =>
        this.#runUnlocked(session, params, { signal, previewScope: effectivePreviewScope })
      );
    session.queue = task.catch(() => {});
    return task;
  }

  async #runUnlocked(session, params = {}, { signal = null, previewScope = null } = {}) {
    if (process.env.AGY_CUA_JS === "off") {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: "[SANDBOX_DISABLED] AGY_CUA_JS=off 已禁用 js 脚本执行；结构化 computer-use 工具仍可正常使用。",
          },
        ],
      };
    }

    const code = params?.code;
    if (typeof code !== "string" || !code.trim()) {
      return {
        isError: true,
        content: [{ type: "text", text: "Error: js expects non-empty JavaScript source" }],
      };
    }
    if (Buffer.byteLength(code, "utf8") > REPL_MAX_SOURCE_BYTES) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `Error: [SOURCE_TOO_LARGE] js source exceeds ${REPL_MAX_SOURCE_BYTES} bytes limit`,
          },
        ],
      };
    }

    const runAbort = new AbortController();
    const onExternalAbort = () => {
      if (!runAbort.signal.aborted) {
        runAbort.abort(signal?.reason || new Error("CANCELLED"));
      }
    };
    if (signal?.aborted) {
      runAbort.abort(signal?.reason || new Error("CANCELLED"));
    } else {
      signal?.addEventListener("abort", onExternalAbort, { once: true });
    }
    session.activeAbortController = runAbort;

    const runnerCheck = await this.#ensureVerifiedRunnerBinary();
    if (!runnerCheck.ok) {
      signal?.removeEventListener("abort", onExternalAbort);
      if (session.activeAbortController === runAbort) session.activeAbortController = null;
      this.#wipeSessionState(session);
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `[SANDBOX_UNAVAILABLE] Strict Seatbelt+JSC script sandbox is unavailable (${runnerCheck.reason}). Fallback to unsandboxed Node worker is disabled; structured computer-use tools remain available.`,
          },
        ],
      };
    }

    if (signal?.aborted || runAbort.signal.aborted) {
      signal?.removeEventListener("abort", onExternalAbort);
      if (session.activeAbortController === runAbort) session.activeAbortController = null;
      this.#wipeSessionState(session);
      return {
        isError: true,
        content: [{ type: "text", text: "[CANCELLED] 请求已在启动前取消。" }],
      };
    }

    const reqTimeout = params?.timeout_ms;
    const timeoutMs =
      Number.isInteger(reqTimeout) && reqTimeout > 0
        ? Math.min(reqTimeout, MAX_REPL_TIMEOUT_MS)
        : DEFAULT_REPL_TIMEOUT_MS;

    let operation;
    try {
      operation = this.#broker.takeoverController.admit({
        name: "repl:run",
        isAi: true,
        isMutating: false,
        allowReadWhenPaused: true,
        signal: runAbort.signal,
      });
      operation.isRepl = true;
      operation.coordinateSession = session.coordinateSession;
    } catch (err) {
      signal?.removeEventListener("abort", onExternalAbort);
      if (session.activeAbortController === runAbort) session.activeAbortController = null;
      if (isTakeoverAbortedError(err)) {
        return {
          isError: true,
          content: [{ type: "text", text: `[${err.code}] ${err.message}` }],
        };
      }
      throw err;
    }
    const runId = `r-${crypto.randomBytes(6).toString("hex")}`;
    const collectedContent = [];
    const pendingHandles = new Map();
    let runEmittedDocs = false;
    let callCount = 0;
    let callInFlight = false;
    let timedOut = false;
    let abortedReason = null;
    let lastMutatingTarget = null;
    let lastMutatingRoute = null;
    let lastMutatingQueryTerm = "";
    let lastUnknownReceipt = null;

    let slotAcquired = false;
    let child = null;
    const isUnknownReason = (why) =>
      Boolean(why && (why.code === "WRITE_OUTCOME_UNKNOWN" || why.deliveryState === "sent_unknown"));
    const killChildNow = (why) => {
      if (why && (!abortedReason || (isUnknownReason(why) && !isUnknownReason(abortedReason)))) {
        abortedReason = why;
      }
      if (!runAbort.signal.aborted) {
        const reasonErr = new Error(why?.message || String(why || "REPL execution aborted"));
        if (why?.code) reasonErr.code = why.code;
        runAbort.abort(reasonErr);
      }
      if (child && child.exitCode === null && child.signalCode === null) {
        try {
          child.kill("SIGKILL");
        } catch {}
      }
    };

    try {
      await this.#acquireRunSlot(operation.signal);
      slotAcquired = true;
    } catch {
      signal?.removeEventListener("abort", onExternalAbort);
      this.#broker.takeoverController.clearOperation(operation);
      if (session.activeAbortController === runAbort) {
        session.activeAbortController = null;
      }
      const isPause =
        operation.signal.reason?.code === "PAUSED" || this.#broker.takeoverController.paused;
      if (isPause) {
        this.#wipeSessionState(session);
        return {
          isError: true,
          content: [{ type: "text", text: `Error: [PAUSED] ${operation.signal.reason?.message || "Computer Use 已被暂停。"}` }],
        };
      }
      this.#wipeSessionState(session);
      return {
        isError: true,
        content: [{ type: "text", text: "Error: [CANCELLED] js execution cancelled while waiting for sandbox slot" }],
      };
    }

    const cleanEnv = {
      PATH: "/usr/bin:/bin",
      LANG: "en_US.UTF-8",
      JSC_useJIT: "false",
      JSC_useWasm: "false",
      JSC_validateOptions: "true",
    };

    child = spawn(runnerCheck.binPath, [], {
      env: cleanEnv,
      stdio: ["pipe", "pipe", "pipe"],
    });
    child.stdin?.on?.("error", () => {});
    session.activeChild = child;

    const onOpAbort = () => {
      const reason = operation.signal.reason;
      if (isTakeoverAbortedError(reason)) {
        killChildNow({
          code: reason.code || "PAUSED",
          message: reason.message,
          ...(reason.deliveryState ? { deliveryState: reason.deliveryState } : {}),
        });
      } else {
        killChildNow({ code: "CANCELLED", message: "js execution cancelled" });
      }
    };
    operation.signal.addEventListener("abort", onOpAbort, { once: true });

    const wallTimer = setTimeout(() => {
      timedOut = true;
      killChildNow({
        code: "TIMEOUT",
        message: `js execution timed out after ${timeoutMs} ms; session reset`,
      });
    }, timeoutMs);
    wallTimer.unref?.();

    const MUTATING_REPL_TOOLS = new Set([
      "click",
      "drag",
      "type_text",
      "press_key",
      "scroll",
      "perform_secondary_action",
      "set_value",
      "act",
      "select_text",
    ]);
    let callInFlightPromise = null;
    let callInFlightMutating = false;

    const sendToChild = (obj) => {
      if (child.stdin?.destroyed || !child.stdin?.writable) return false;
      try {
        child.stdin.write(`${JSON.stringify(obj)}\n`);
        return true;
      } catch {
        return false;
      }
    };

    const handleRpcCall = async (msg) => {
      if (msg.runId !== runId) return;
      const replyErr = (code, message) => {
        sendToChild({ v: 1, type: "reply", runId, id: msg.id, ok: false, error: { code, message } });
      };

      if (timedOut || runAbort.signal.aborted || operation.signal.aborted) {
        replyErr(
          timedOut ? "TIMEOUT" : "CANCELLED",
          timedOut ? "js execution timed out before dispatching RPC" : "REPL execution already aborted"
        );
        return;
      }

      if (callInFlight) {
        replyErr("CONCURRENT_RPC_NOT_ALLOWED", "Only 1 in-flight desktop RPC per run is permitted");
        return;
      }
      callCount += 1;
      if (callCount > REPL_MAX_CALLS_PER_RUN) {
        replyErr("RPC_CALL_LIMIT_EXCEEDED", `Exceeded max ${REPL_MAX_CALLS_PER_RUN} desktop calls per run`);
        return;
      }

      const op = String(msg.op || "");
      const args = msg.args && typeof msg.args === "object" && !Array.isArray(msg.args) ? msg.args : {};
      if (!REPL_ALLOWED_OPS.has(op)) {
        replyErr("FORBIDDEN_REPL_OP", `Disallowed REPL operation: ${op}`);
        return;
      }

      callInFlight = true;
      try {
        if (timedOut || runAbort.signal.aborted || operation.signal.aborted) {
          replyErr(timedOut ? "TIMEOUT" : "CANCELLED", "REPL execution already aborted");
          return;
        }
        if (op === "cua.getState" || op === "cua.listApps") {
          const raw = await this.#broker.executeToolCall("list_apps", {}, {
            source: "ai-repl",
            parentOperation: operation,
            signal: operation.signal,
            isRepl: true,
            previewScope,
          });
          if (raw?.isError) {
            const msgTxt = extractResultText(raw);
            replyErr(classifyToolErrorCode(msgTxt), msgTxt);
            return;
          }
          sendToChild({
            v: 1,
            type: "reply",
            runId,
            id: msg.id,
            ok: true,
            value: { apps: formatAppsForRepl(raw) },
          });
          return;
        }

        const abortOnUnknownOutcome = (toolRes, fallbackLabel) => {
          if (!isWriteOutcomeUnknown(toolRes)) return false;
          const errText = extractResultText(toolRes) || `${fallbackLabel} outcome unknown`;
          lastUnknownReceipt =
            toolRes?.structuredContent ||
            buildActionReceipt({
              dispatch: "sent_unknown",
              effect: "not_checked",
              route: toolRes?._deliveryReceipt?.route || lastMutatingRoute,
              target: toolRes?._deliveryReceipt?.target || lastMutatingTarget,
              queryTerm: lastMutatingQueryTerm,
            });
          killChildNow({
            code: "WRITE_OUTCOME_UNKNOWN",
            message: errText,
            deliveryState: "sent_unknown",
          });
          replyErr("WRITE_OUTCOME_UNKNOWN", errText);
          return true;
        };

        if (op === "cua.getApp") {
          const reqApp = typeof args.app === "string" ? args.app.trim() : "";
          if (!reqApp) {
            replyErr("INVALID_ARGS", "getApp requires app name or bundle ID");
            return;
          }
          let initialStateText = "";
          if (args.initialState !== false) {
            const allowLaunch = args.allow_launch === true || args.allowLaunch === true;
            const allowWake =
              args.allow_renderer_wake !== false && args.allowRendererWake !== false;
            const getAppArgs = {
              app: reqApp,
              text_limit: "max",
              window_placement: "keep",
              ...(allowLaunch ? { allow_launch: true } : {}),
              ...(!allowWake ? { allow_renderer_wake: false } : {}),
            };
            callInFlightMutating = !isStrictlyReadOnlyToolCall("get_app_state", getAppArgs);
            if (callInFlightMutating) {
              const curMeta = this.#broker?.registry?.getMeta?.(reqApp);
              lastMutatingTarget = {
                bundleId: curMeta?.bundleId || (reqApp.includes(".") ? reqApp : null),
                pid: curMeta?.pid || null,
                processToken: curMeta?.processToken || null,
                windowId: curMeta?.windowId || null,
              };
              lastMutatingRoute = "get_app_state";
              lastMutatingQueryTerm = "";
            }
            const stateRes = await this.#broker.executeToolCall(
              "get_app_state",
              getAppArgs,
              {
                source: "ai-repl",
                parentOperation: operation,
                signal: operation.signal,
                isRepl: true,
                previewScope,
              }
            );
            if (abortOnUnknownOutcome(stateRes, "get_app_state")) {
              return;
            }
            if (stateRes?.isError) {
              const msgTxt = extractResultText(stateRes);
              replyErr(classifyToolErrorCode(msgTxt), msgTxt);
              return;
            }
            initialStateText = extractResultText(stateRes);
          }
          if (timedOut || runAbort.signal.aborted || operation.signal.aborted) {
            replyErr(
              timedOut ? "TIMEOUT" : "CANCELLED",
              "REPL execution aborted before creating app handle"
            );
            return;
          }
          const appMeta = this.#broker.registry.getMeta(reqApp);
          const handleId = `h-${session.nextHandleSeq++}`;
          pendingHandles.set(handleId, {
            handleId,
            app: reqApp,
            pid: appMeta?.pid || null,
            processToken: appMeta?.processToken || null,
          });
          sendToChild({
            v: 1,
            type: "reply",
            runId,
            id: msg.id,
            ok: true,
            value: {
              handleId,
              app: reqApp,
              ...(initialStateText ? { initialStateText } : {}),
            },
          });
          return;
        }

        const handleId = String(args.handleId || "");
        const handle = pendingHandles.get(handleId) || session.appHandles.get(handleId);
        if (!handle) {
          replyErr("INVALID_APP_HANDLE", `App handle "${handleId}" is missing or expired`);
          return;
        }
        const liveMeta = this.#broker.registry.getMeta(handle.app);
        if (
          (handle.pid && liveMeta?.pid && liveMeta.pid !== handle.pid) ||
          (handle.processToken &&
            liveMeta?.processToken &&
            liveMeta.processToken !== handle.processToken)
        ) {
          replyErr(
            "STALE_APP_HANDLE",
            `[STALE_APP_HANDLE] App handle "${handleId}" is stale (process restarted or changed); call cua.getApp again`
          );
          return;
        }
        if (!handle.pid && liveMeta?.pid) {
          handle.pid = liveMeta.pid;
          handle.processToken = liveMeta.processToken || handle.processToken || null;
        }

        if (op === "app.verifyState") {
          const verifyRes = await verifyWindowState({
            windowId: args.windowId,
            expectedTarget: args.expectedTarget,
            predicates: args.predicates,
            timeoutMs: args.timeoutMs,
            stableSamples: args.stableSamples,
            signal: operation.signal,
            actionMetrics: this.#broker?.actionMetrics || null,
            source: "repl",
            checkOwnership:
              typeof this.#broker?.checkVerifyTargetOwnership === "function"
                ? ({ expectedTarget, signal: ownSignal }) =>
                    this.#broker.checkVerifyTargetOwnership(handle.app, expectedTarget, {
                      signal: ownSignal,
                    })
                : null,
            readObservation: ({ remainingBudgetMs, signal: obsSignal, pinnedTarget, appIdentity }) =>
              this.#broker.sampleWindowObservation({
                app: handle.app,
                windowId: args.windowId,
                expectedTarget: pinnedTarget || args.expectedTarget,
                appIdentity,
                budgetMs: Math.min(450, Math.max(80, remainingBudgetMs || 450)),
                signal: obsSignal,
                operation,
              }),
          });
          sendToChild({
            v: 1,
            type: "reply",
            runId,
            id: msg.id,
            ok: true,
            value: verifyRes,
          });
          return;
        }

        const { toolName, toolArgs } = buildBrokerToolCallForReplOp(op, args, handle.app);
        callInFlightMutating =
          MUTATING_REPL_TOOLS.has(toolName) ||
          !isStrictlyReadOnlyToolCall(toolName, toolArgs);
        if (callInFlightMutating) {
          const curMeta = this.#broker.registry.getMeta(handle.app);
          const preEl =
            toolArgs?.element_index !== undefined
              ? curMeta?.elements?.get(String(toolArgs.element_index).replace(/^@s\d+:/iu, "")) || null
              : null;
          lastMutatingTarget = {
            bundleId: curMeta?.bundleId || (handle.app.includes(".") ? handle.app : null),
            pid: curMeta?.pid || handle.pid || null,
            processToken: curMeta?.processToken || handle.processToken || null,
            windowId: toolArgs?.window_id || curMeta?.windowId || null,
          };
          lastMutatingRoute = toolName;
          lastMutatingQueryTerm = extractReusableQueryTerm({
            toolName,
            cleanArgs: toolArgs,
            preElement: preEl,
            isSecure: Boolean(preEl?.isSecure),
          });
        }
        if (timedOut || runAbort.signal.aborted || operation.signal.aborted) {
          replyErr(timedOut ? "TIMEOUT" : "CANCELLED", "REPL execution aborted before broker dispatch");
          return;
        }
        const toolRes = await this.#broker.executeToolCall(toolName, toolArgs, {
          source: "ai-repl",
          parentOperation: operation,
          signal: operation.signal,
          isRepl: true,
          previewScope,
        });
        const postMeta = this.#broker.registry.getMeta(handle.app);
        if (!handle.pid && postMeta?.pid) {
          handle.pid = postMeta.pid;
          handle.processToken = postMeta.processToken || handle.processToken || null;
        }
        if (callInFlightMutating) {
          if (toolRes?.structuredContent?.target) {
            lastMutatingTarget = toolRes.structuredContent.target;
          } else if (postMeta?.pid && postMeta?.windowId) {
            lastMutatingTarget = {
              bundleId: postMeta.bundleId || lastMutatingTarget?.bundleId || null,
              pid: postMeta.pid,
              processToken: postMeta.processToken || lastMutatingTarget?.processToken || null,
              windowId: postMeta.windowId,
            };
          }
          if (toolRes?.structuredContent?.route) {
            lastMutatingRoute = toolRes.structuredContent.route;
          }
        }

        if (abortOnUnknownOutcome(toolRes, toolName)) {
          return;
        }
        if (toolRes?.isError) {
          const errText = extractResultText(toolRes) || `${toolName} failed`;
          replyErr(classifyToolErrorCode(errText), errText);
          return;
        }

        if (op === "app.query") {
          const parsed = JSON.parse(extractResultText(toolRes) || "{}");
          sendToChild({ v: 1, type: "reply", runId, id: msg.id, ok: true, value: parsed });
          return;
        }
        if (op === "app.act") {
          const rawTxt = extractResultText(toolRes) || "{}";
          let parsed = {};
          try {
            parsed = JSON.parse(rawTxt);
          } catch {
            parsed = { rawText: rawTxt };
          }
          const img = extractResultImage(toolRes);
          sendToChild({
            v: 1,
            type: "reply",
            runId,
            id: msg.id,
            ok: true,
            value: {
              ...parsed,
              ...(img?.data ? { imageBase64: img.data, imageMimeType: img.mimeType || "image/jpeg" } : {}),
            },
          });
          return;
        }
        if (op === "app.getAXState") {
          sendToChild({
            v: 1,
            type: "reply",
            runId,
            id: msg.id,
            ok: true,
            value: { text: extractResultText(toolRes) },
          });
          return;
        }
        if (op === "app.getScreenshot") {
          const img = extractResultImage(toolRes);
          if (!img?.data) {
            replyErr("SCREENSHOT_UNAVAILABLE", `Screenshot unavailable for ${handle.app}`);
            return;
          }
          sendToChild({
            v: 1,
            type: "reply",
            runId,
            id: msg.id,
            ok: true,
            value: { mimeType: img.mimeType || "image/jpeg", data: img.data },
          });
          return;
        }
        if (op === "app.getAXStateAndScreenshot") {
          sendToChild({
            v: 1,
            type: "reply",
            runId,
            id: msg.id,
            ok: true,
            value: {
              state: extractResultText(toolRes),
              images: extractImagesFromResult(toolRes),
            },
          });
          return;
        }

        const receipt = toolRes?._deliveryReceipt || null;
        const v1Receipt = toolRes?.structuredContent || receipt?.v1 || null;
        sendToChild({
          v: 1,
          type: "reply",
          runId,
          id: msg.id,
          ok: true,
          value: receipt
            ? {
                ok: true,
                ...(receipt.delivery ? { delivery: receipt.delivery } : {}),
                ...(receipt.route ? { route: receipt.route } : {}),
                ...(receipt.executedRoute ? { executedRoute: receipt.executedRoute } : {}),
                ...(receipt.requestedRoute ? { requestedRoute: receipt.requestedRoute } : {}),
                ...(receipt.deliveryScope ? { deliveryScope: receipt.deliveryScope } : {}),
                ...(v1Receipt?.target ? { target: v1Receipt.target } : {}),
                ...(v1Receipt ? { structuredContent: v1Receipt } : {}),
              }
            : { ok: true },
        });
      } catch (err) {
        if (isTakeoverAbortedError(err)) {
          const isWriteUnk =
            err?.code === "WRITE_OUTCOME_UNKNOWN" || err?.deliveryState === "sent_unknown";
          killChildNow({
            code: err.code || "PAUSED",
            message: err.message,
            ...(isWriteUnk ? { deliveryState: "sent_unknown" } : {}),
          });
          replyErr(err.code || "PAUSED", err.message);
          return;
        }
        if (err?.code === "INVALID_ARGS") {
          replyErr("INVALID_ARGS", err.message);
          return;
        }
        replyErr("REPL_RPC_ERROR", err instanceof Error ? err.message : String(err));
      } finally {
        callInFlight = false;
        callInFlightMutating = false;
      }
    };

    try {
      const outcome = await new Promise((resolve) => {
        let settled = false;
        let stdoutBuf = "";
        let stderrBuf = "";
        let readySeen = false;
        let runSent = false;

        const finish = (res) => {
          if (settled) return;
          settled = true;
          resolve(res);
        };

        child.stdout.setEncoding("utf8");
        child.stderr.setEncoding("utf8");
        child.stderr.on("data", (d) => {
          stderrBuf = (stderrBuf + String(d)).slice(-4096);
        });

        child.stdout.on("data", (chunk) => {
          stdoutBuf += chunk;
          if (Buffer.byteLength(stdoutBuf, "utf8") > REPL_MAX_LINE_BYTES) {
            killChildNow({ code: "LINE_TOO_LARGE", message: "Runner stdout exceeded 2 MiB line limit" });
            return;
          }
          let nl;
          while ((nl = stdoutBuf.indexOf("\n")) >= 0) {
            const line = stdoutBuf.slice(0, nl).trim();
            stdoutBuf = stdoutBuf.slice(nl + 1);
            if (!line) continue;
            let msg;
            try {
              msg = JSON.parse(line);
            } catch {
              continue;
            }
            if (!msg || typeof msg !== "object" || Array.isArray(msg)) continue;

            if (msg.type === "fatal") {
              finish({
                kind: "fatal",
                code: msg.error?.code || "SANDBOX_UNAVAILABLE",
                message: msg.error?.message || "Sandbox startup failed",
              });
              killChildNow();
              return;
            }

            if (msg.type === "ready" && !readySeen) {
              readySeen = true;
              if (!runSent) {
                runSent = true;
                sendToChild({
                  v: 1,
                  type: "run",
                  runId,
                  code,
                  bindings: session.bindings,
                  session: session.session,
                  requestMeta: params?.requestMeta || {},
                  timeoutMs,
                });
              }
              continue;
            }

            if (msg.runId && msg.runId !== runId) continue;

            if (msg.type === "out" && msg.item) {
              const isCoreDocs = msg.item?._meta?.id === "cua.core";
              if (isCoreDocs) {
                if (session.docsEmitted || runEmittedDocs) continue;
                runEmittedDocs = true;
              }
              if (collectedContent.length < 256) {
                if (msg.item.type === "text") {
                  let textVal = String(msg.item.text ?? "");
                  if (isCoreDocs && isLocalHttpPreviewHost(params?.host)) {
                    const liveUrl = params?.liveViewUrl || params?.t3LiveUrl || "";
                    const replacement = liveUrl
                      ? `[Computer Use 实时小窗](${liveUrl})`
                      : "the local HTTP live mini-window link";
                    textVal = textVal.replace(
                      "`[Computer Use 小窗](sidecar://computer-use-preview/)`",
                      replacement
                    );
                  }
                  collectedContent.push({ type: "text", text: textVal });
                } else if (msg.item.type === "image") {
                  collectedContent.push({
                    type: "image",
                    mimeType: String(msg.item.mimeType || "image/jpeg"),
                    data: String(msg.item.data || ""),
                  });
                } else {
                  collectedContent.push(msg.item);
                }
              }
              continue;
            }

            if (msg.type === "call") {
              const rpcPromise = handleRpcCall(msg);
              callInFlightPromise = rpcPromise;
              rpcPromise.finally(() => {
                if (callInFlightPromise === rpcPromise) {
                  callInFlightPromise = null;
                }
              });
              continue;
            }

            if (msg.type === "done") {
              finish({
                kind: "done",
                ok: Boolean(msg.ok),
                bindings: msg.bindings,
                session: msg.session,
                error: msg.error || null,
              });
              return;
            }
          }
        });

        child.on("error", (err) => {
          finish({
            kind: "crash",
            code: "SANDBOX_UNAVAILABLE",
            message: err?.message || "Failed to spawn CUAScriptRunner",
          });
        });

        child.on("exit", (exitCode, exitSignal) => {
          if (abortedReason) {
            finish({
              kind: "aborted",
              code: abortedReason.code,
              message: abortedReason.message,
              ...(abortedReason.deliveryState ? { deliveryState: abortedReason.deliveryState } : {}),
            });
          } else if (exitSignal === "SIGXCPU") {
            finish({
              kind: "cpu_limit",
              code: "CPU_TIME_LIMIT",
              message: "JavaScript CPU time limit exceeded (RLIMIT_CPU)",
            });
          } else if (!readySeen) {
            finish({
              kind: "fatal",
              code: "SANDBOX_UNAVAILABLE",
              message: `CUAScriptRunner failed before ready (code=${exitCode}, signal=${exitSignal})${stderrBuf ? `: ${stderrBuf.trim()}` : ""}`,
            });
          } else {
            finish({
              kind: "crash",
              code: "RUNNER_CRASHED",
              message: `CUAScriptRunner exited unexpectedly (code=${exitCode}, signal=${exitSignal})${stderrBuf ? `: ${stderrBuf.trim()}` : ""}`,
            });
          }
        });
      });

      if (callInFlightPromise) {
        const wasMutating = callInFlightMutating;
        let rpcSettled = false;
        const trackedRpc = callInFlightPromise.catch(() => {}).finally(() => {
          rpcSettled = true;
        });
        const waitMs = wasMutating ? 3500 : 250;
        let waitTimer;
        await Promise.race([
          trackedRpc,
          new Promise((resolve) => {
            waitTimer = setTimeout(resolve, waitMs);
            waitTimer.unref?.();
          }),
        ]);
        clearTimeout(waitTimer);
        if (!rpcSettled && wasMutating && outcome.kind === "aborted") {
          killChildNow({
            code: "WRITE_OUTCOME_UNKNOWN",
            deliveryState: "sent_unknown",
            message:
              "REPL aborted while a mutating desktop tool call remained in flight; write outcome is unknown.",
          });
        }
      }

      if (abortedReason?.code === "WRITE_OUTCOME_UNKNOWN" || abortedReason?.deliveryState === "sent_unknown") {
        const preservedTarget = lastMutatingTarget;
        const preservedReceipt = lastUnknownReceipt;
        const preservedRoute = lastMutatingRoute;
        const preservedQuery = lastMutatingQueryTerm;
        this.#wipeSessionState(session);
        collectedContent.push({
          type: "text",
          text: formatWriteUnknownErrorText(abortedReason.message),
        });
        return buildWriteUnknownReplResult(
          collectedContent,
          preservedReceipt,
          preservedTarget,
          preservedRoute,
          preservedQuery
        );
      }

      if (outcome.kind === "done" && outcome.ok) {
        if (callInFlight) {
          this.#wipeSessionState(session);
          collectedContent.push({
            type: "text",
            text: "Error: [INCOMPLETE_RPC] Script exited while a desktop tool call was still in flight; session reset",
          });
          return truncateMcpResultTo256KiB({ content: collectedContent, isError: true });
        }
        const canCommit =
          !timedOut &&
          !operation.signal.aborted &&
          operation.epoch === this.#broker.takeoverController.pauseEpoch;
        if (canCommit) {
          try {
            const committed = validateBindingsPayload(outcome.bindings, outcome.session);
            session.bindings = committed.bindings;
            session.session = committed.session;
            for (const [k, v] of pendingHandles) {
              session.appHandles.set(k, v);
            }
            while (session.appHandles.size > 64) {
              const oldestKey = session.appHandles.keys().next().value;
              if (oldestKey === undefined) break;
              session.appHandles.delete(oldestKey);
            }
            if (runEmittedDocs) {
              session.docsEmitted = true;
            }
          } catch (commitErr) {
            collectedContent.push({
              type: "text",
              text: `Error: ${commitErr instanceof Error ? commitErr.message : String(commitErr)}`,
            });
            return truncateMcpResultTo256KiB({ content: collectedContent, isError: true });
          }
        }
        if (collectedContent.length === 0) {
          collectedContent.push({ type: "text", text: "(no output)" });
        }
        return truncateMcpResultTo256KiB({ content: collectedContent, isError: false });
      }

      if (outcome.kind === "done" && !outcome.ok) {
        const errCode = String(outcome.error?.code || "JS_ERROR");
        const errMsg = String(outcome.error?.message || "Script failed");
        const isWriteUnk = errCode === "WRITE_OUTCOME_UNKNOWN";
        const isTakeoverErr = errCode === "PAUSED" || errCode === "CANCELLED";
        const isCpuErr = errCode === "CPU_TIME_LIMIT";
        const preservedTarget = lastMutatingTarget;
        const preservedReceipt = lastUnknownReceipt;
        const preservedRoute = lastMutatingRoute;
        const preservedQuery = lastMutatingQueryTerm;
        if (isTakeoverErr || isCpuErr || isWriteUnk) {
          // Wipe bindings & handles on CPU limit, write-unknown, or takeover/cancel; preserve only on ordinary JS errors
          this.#wipeSessionState(session);
        }
        collectedContent.push({
          type: "text",
          text: isWriteUnk
            ? formatWriteUnknownErrorText(errMsg)
            : isTakeoverErr
              ? `Error: [${errCode}] ${errMsg}`
              : `Error: ${errMsg}`,
        });
        return isWriteUnk
          ? buildWriteUnknownReplResult(
              collectedContent,
              preservedReceipt,
              preservedTarget,
              preservedRoute,
              preservedQuery
            )
          : truncateMcpResultTo256KiB({ content: collectedContent, isError: true });
      }

      // Timeout, CPU kill, crash, fatal sandbox error, pause, cancel, or write-unknown -> ALWAYS wipe session!
      const preservedTarget = lastMutatingTarget;
      const preservedReceipt = lastUnknownReceipt;
      const preservedRoute = lastMutatingRoute;
      const preservedQuery = lastMutatingQueryTerm;
      this.#wipeSessionState(session);
      const isWriteUnkOutcome =
        outcome.code === "WRITE_OUTCOME_UNKNOWN" || outcome.deliveryState === "sent_unknown";
      const errText = isWriteUnkOutcome
        ? formatWriteUnknownErrorText(outcome.message)
        : outcome.code === "SANDBOX_UNAVAILABLE" ||
            outcome.code === "PAUSED" ||
            outcome.code === "CANCELLED"
          ? `Error: [${outcome.code}] ${outcome.message}`
          : `Error: ${outcome.message}`;
      collectedContent.push({ type: "text", text: errText });
      return isWriteUnkOutcome
        ? buildWriteUnknownReplResult(
            collectedContent,
            preservedReceipt,
            preservedTarget,
            preservedRoute,
            preservedQuery
          )
        : truncateMcpResultTo256KiB({ content: collectedContent, isError: true });
    } finally {
      clearTimeout(wallTimer);
      operation.signal.removeEventListener("abort", onOpAbort);
      signal?.removeEventListener("abort", onExternalAbort);
      this.#broker.takeoverController.clearOperation(operation);
      if (session.activeAbortController === runAbort) {
        session.activeAbortController = null;
      }
      if (session.activeChild === child) {
        session.activeChild = null;
      }
      killChildNow();
      if (timedOut) {
        this.#wipeSessionState(session);
      }
      if (slotAcquired) {
        this.#releaseRunSlot();
      }
    }
  }
}
