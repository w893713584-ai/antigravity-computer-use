import { performance } from "node:perf_hooks";

export const SECURITY_PROMPT_KINDS = Object.freeze([
  "tcc",
  "security_agent",
  "accessibility_consent",
  "local_authentication",
  "gatekeeper",
  "location_consent",
  "unknown_consent",
]);

export const SECURITY_PROMPT_STATUSES = Object.freeze([
  "complete",
  "unknown",
]);

export const SECURITY_PROMPT_REASONS = Object.freeze([
  "invalidated",
  "locked",
  "inventory_unavailable",
  "ax_unavailable",
  "budget_exceeded",
  null,
]);

export const SECURITY_PROMPT_MAX_ENTRIES = 32;
export const DEFAULT_PROMPT_STATE_TTL_MS = 125;
export const DEFAULT_PROMPT_PROBE_TIMEOUT_MS = 150;

export function hasActiveSecurityPromptChannel({
  explicitSecurityPromptGuard = false,
  desktopHelperClient = null,
  axBridge = null,
} = {}) {
  const axConfigured = Boolean(
    axBridge &&
      typeof axBridge.probeSecurityPrompts === "function" &&
      (typeof axBridge.configuredEnabled === "boolean"
        ? axBridge.configuredEnabled
        : axBridge.enabled !== false)
  );
  return Boolean(
    explicitSecurityPromptGuard ||
      typeof desktopHelperClient?.probeSecurityPrompts === "function" ||
      axConfigured
  );
}

const KIND_SET = new Set(SECURITY_PROMPT_KINDS);
const REASON_SET = new Set(SECURITY_PROMPT_REASONS);

export function createSecurityPromptError(code, message, details = {}) {
  const err = new Error(message);
  err.name = "SecurityPromptError";
  err.code = code;
  err.fatal = true;
  err.deliveryState = "not_sent";
  err.securityPrompt = details;
  return err;
}

export function makeSecurityPromptProtectedError(details = {}) {
  const kinds = Array.isArray(details.matchedEntries)
    ? details.matchedEntries.map((e) => e.kind).filter(Boolean)
    : [];
  const label = kinds.length > 0 ? kinds.join(",") : (details.reason || "protected_prompt");
  return createSecurityPromptError(
    "SECURITY_PROMPT_PROTECTED",
    `Action refused by security prompt protection (${label}).`,
    {
      ...details,
      code: "SECURITY_PROMPT_PROTECTED",
    }
  );
}

export function makeSecurityPromptUnverifiedError(details = {}) {
  const reason = details.reason || "unverified";
  return createSecurityPromptError(
    "SECURITY_PROMPT_UNVERIFIED",
    `Security prompt state could not be verified within safety budget (${reason}).`,
    {
      ...details,
      code: "SECURITY_PROMPT_UNVERIFIED",
    }
  );
}

function validateBoundsPt(raw) {
  if (!raw || typeof raw !== "object") return null;
  const x = Number(raw.x);
  const y = Number(raw.y);
  const width = Number(raw.width);
  const height = Number(raw.height);
  if (
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return null;
  }
  return { x, y, width, height };
}

function validateEntry(raw) {
  if (!raw || typeof raw !== "object") return null;
  const pid = Number(raw.pid);
  const windowId = Number(raw.windowId);
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  if (!Number.isSafeInteger(windowId) || windowId <= 0) return null;
  const kind = typeof raw.kind === "string" ? raw.kind : "";
  if (!KIND_SET.has(kind)) return null;
  const boundsPt = validateBoundsPt(raw.boundsPt);
  if (!boundsPt) return null;
  const processToken =
    raw.processToken === null || raw.processToken === undefined
      ? null
      : (typeof raw.processToken === "string" && raw.processToken.length > 0 ? raw.processToken : undefined);
  if (processToken === undefined) return null;
  return {
    pid,
    processToken,
    windowId,
    kind,
    boundsPt,
  };
}

export function validateSecurityPromptState(raw) {
  if (!raw || typeof raw !== "object") return null;
  const seq = Number(raw.seq);
  if (!Number.isSafeInteger(seq) || seq < 0) return null;
  const status = raw.status;
  if (status !== "complete" && status !== "unknown") return null;

  let reason = raw.reason === undefined ? null : raw.reason;
  if (status === "complete") {
    if (reason !== null) return null;
  } else {
    if (reason === null || !REASON_SET.has(reason)) return null;
  }

  let frontmostPid = null;
  if (raw.frontmostPid !== null && raw.frontmostPid !== undefined) {
    const parsedFront = Number(raw.frontmostPid);
    if (!Number.isSafeInteger(parsedFront) || parsedFront <= 0) return null;
    frontmostPid = parsedFront;
  }

  if (!Array.isArray(raw.entries)) return null;
  if (raw.entries.length > SECURITY_PROMPT_MAX_ENTRIES) return null;
  const entries = [];
  for (const item of raw.entries) {
    const parsed = validateEntry(item);
    if (!parsed) return null;
    entries.push(parsed);
  }

  return {
    seq,
    status,
    reason,
    frontmostPid,
    entries,
  };
}

function pointInsideRect(pt, rect) {
  if (!pt || !rect) return false;
  const x = Number(pt.x);
  const y = Number(pt.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
  return x >= rect.x && x <= rect.x + rect.width && y >= rect.y && y <= rect.y + rect.height;
}

function rectsOverlap(a, b) {
  if (!a || !b) return false;
  return (
    a.x < b.x + b.width &&
    a.x + a.width > b.x &&
    a.y < b.y + b.height &&
    a.y + a.height > b.y
  );
}

export function evaluatePromptStateAgainstTarget(state, target = {}) {
  if (!state || typeof state !== "object") {
    return { decision: "unverified", reason: "missing_state", matchedEntries: [] };
  }
  const entries = Array.isArray(state.entries) ? state.entries : [];
  const matched = [];
  const targetPid = Number.isSafeInteger(Number(target?.pid)) && Number(target.pid) > 0
    ? Number(target.pid)
    : null;
  const targetWindowId = Number.isSafeInteger(Number(target?.windowId)) && Number(target.windowId) > 0
    ? Number(target.windowId)
    : null;
  const requiresForegroundFocus = Boolean(target?.requiresForegroundFocus || target?.globalKeyboard);
  const pointCandidates = [];
  if (target?.pointPt) pointCandidates.push(target.pointPt);
  if (target?.dragStartPt) pointCandidates.push(target.dragStartPt);
  if (target?.dragEndPt) pointCandidates.push(target.dragEndPt);

  for (const entry of entries) {
    let hitReason = null;
    if (targetWindowId !== null && entry.windowId === targetWindowId) {
      hitReason = "target_window_id";
    } else if (targetPid !== null && entry.pid === targetPid) {
      hitReason = "target_pid";
    } else if (
      requiresForegroundFocus &&
      state.frontmostPid !== null &&
      entry.pid === state.frontmostPid
    ) {
      hitReason = "frontmost_security_prompt";
    } else if (pointCandidates.some((pt) => pointInsideRect(pt, entry.boundsPt))) {
      hitReason = "coordinate_overlap";
    } else if (target?.boundsPt && target?.checkBoundsOverlap && rectsOverlap(target.boundsPt, entry.boundsPt)) {
      hitReason = "bounds_overlap";
    }

    if (hitReason) {
      matched.push({ ...entry, hitReason });
    }
  }

  if (matched.length > 0) {
    return {
      decision: "protected",
      reason: matched[0].hitReason,
      matchedEntries: matched,
    };
  }

  if (state.status !== "complete") {
    return {
      decision: "unverified",
      reason: state.reason || "unknown",
      matchedEntries: [],
    };
  }

  return {
    decision: "safe",
    reason: null,
    matchedEntries: [],
  };
}

export class SecurityPromptGuard {
  #nowMs;
  #ttlMs;
  #probeTimeoutMs;
  #probeHelper;
  #probeJxa;
  #onProtectedState;

  #helperConnected = false;
  #helperGeneration = 0;
  #helperCapable = false;
  #helperState = null;
  #jxaState = null;
  #recentProtectedStates = [];

  constructor(options = {}) {
    this.#nowMs = typeof options.nowMs === "function" ? options.nowMs : () => performance.now();
    this.#ttlMs =
      Number.isFinite(Number(options.ttlMs)) && Number(options.ttlMs) > 0
        ? Number(options.ttlMs)
        : DEFAULT_PROMPT_STATE_TTL_MS;
    this.#probeTimeoutMs =
      Number.isFinite(Number(options.probeTimeoutMs)) && Number(options.probeTimeoutMs) > 0
        ? Number(options.probeTimeoutMs)
        : DEFAULT_PROMPT_PROBE_TIMEOUT_MS;
    this.#probeHelper = typeof options.probeHelper === "function" ? options.probeHelper : null;
    this.#probeJxa = typeof options.probeJxa === "function" ? options.probeJxa : null;
    this.#onProtectedState =
      typeof options.onProtectedState === "function" ? options.onProtectedState : null;
  }

  setProbeHandlers({ probeHelper = undefined, probeJxa = undefined } = {}) {
    if (probeHelper !== undefined) {
      this.#probeHelper = typeof probeHelper === "function" ? probeHelper : null;
    }
    if (probeJxa !== undefined) {
      this.#probeJxa = typeof probeJxa === "function" ? probeJxa : null;
    }
  }

  updateHelperConnection({ connected = false, generation = 0, capabilities = null } = {}) {
    const gen = Number.isSafeInteger(Number(generation)) ? Number(generation) : 0;
    const nextCapable = Boolean(
      connected &&
      capabilities &&
      Number(capabilities.securityPromptVersion) >= 1
    );
    if (!connected || gen !== this.#helperGeneration) {
      this.#helperState = null;
    }
    this.#helperConnected = Boolean(connected);
    this.#helperGeneration = gen;
    this.#helperCapable = nextCapable;
    if (!nextCapable) {
      this.#helperState = null;
    }
  }

  onHelperPushState(rawState, generation = this.#helperGeneration) {
    const gen = Number.isSafeInteger(Number(generation)) ? Number(generation) : 0;
    if (!this.#helperConnected || gen !== this.#helperGeneration) {
      return;
    }
    if (rawState === null || rawState === undefined) {
      this.#helperState = null;
      return;
    }

    const parsed = validateSecurityPromptState(rawState);
    const receivedAtMs = this.#nowMs();
    if (!parsed) {
      this.#helperState = {
        seq: this.#helperState?.seq ?? 0,
        status: "unknown",
        reason: "invalidated",
        frontmostPid: null,
        entries: [],
        receivedAtMs,
        generation: gen,
      };
      return;
    }

    if (this.#helperState && (parsed.seq < this.#helperState.seq ||
        (parsed.seq === this.#helperState.seq && parsed.status !== "unknown"))) {
      return;
    }

    this.#helperState = {
      ...parsed,
      receivedAtMs,
      generation: gen,
    };

    if (parsed.entries.length > 0 || (parsed.status === "unknown" && parsed.reason === "locked")) {
      this.#rememberProtectedState("desktop_helper", this.#helperState);
      try {
        this.#onProtectedState?.(this.#helperState);
      } catch {
        // Ignore observer errors so state guard stays consistent.
      }
    }
  }

  #rememberProtectedState(source, state) {
    if (!state.entries.length && state.reason !== "locked") return;
    this.#recentProtectedStates = this.#recentProtectedStates.filter(
      (entry) => state.receivedAtMs - entry.state.receivedAtMs <= this.#ttlMs
    );
    this.#recentProtectedStates.push({ source, state });
  }

  getCachedSnapshot() {
    return {
      helperConnected: this.#helperConnected,
      helperGeneration: this.#helperGeneration,
      helperCapable: this.#helperCapable,
      helperState: this.#helperState ? { ...this.#helperState } : null,
      jxaState: this.#jxaState ? { ...this.#jxaState } : null,
    };
  }

  #assertNoUnidirectionalPositiveHit(target, nowMs) {
    this.#recentProtectedStates = this.#recentProtectedStates.filter(
      (entry) => nowMs - entry.state.receivedAtMs <= this.#ttlMs
    );
    for (const { source: sourceName, state } of this.#recentProtectedStates) {
      const ageMs = nowMs - state.receivedAtMs;
      if (ageMs > this.#ttlMs) continue;
      if (state.status === "unknown" && state.reason === "locked") {
        throw makeSecurityPromptUnverifiedError({ source: sourceName, reason: "locked" });
      }
      const evalRes = evaluatePromptStateAgainstTarget(state, target);
      if (evalRes.decision === "protected") {
        throw makeSecurityPromptProtectedError({
          source: sourceName,
          reason: evalRes.reason,
          matchedEntries: evalRes.matchedEntries,
          seq: state.seq,
        });
      }
    }
  }

  // OCR is stricter than target-specific write permits: even another app's
  // prompt blocks it. A private probe must not replace a writer's cached permit.
  assertOcrSafe(raw, generation) {
    const state = validateSecurityPromptState(raw);
    if (!this.#helperConnected || !this.#helperCapable || generation !== this.#helperGeneration ||
        state?.status !== "complete" || state.seq < (this.#helperState?.seq ?? 0)) {
      throw makeSecurityPromptUnverifiedError();
    }
    const now = this.#nowMs();
    if (state.entries.length || this.#recentProtectedStates.some(
      hit => now - hit.state.receivedAtMs <= this.#ttlMs
    )) throw makeSecurityPromptProtectedError();
  }

  async prepareDispatchPermit(target = {}, options = {}) {
    const ttlMs =
      Number.isFinite(Number(options.ttlMs)) && Number(options.ttlMs) > 0
        ? Number(options.ttlMs)
        : this.#ttlMs;
    const probeTimeoutMs =
      Number.isFinite(Number(options.probeTimeoutMs)) && Number(options.probeTimeoutMs) > 0
        ? Number(options.probeTimeoutMs)
        : this.#probeTimeoutMs;
    const probeStartMs = this.#nowMs();
    const deadlineMs = probeStartMs + ttlMs;

    // Unidirectional safety latch: an active recent hit on either probe channel rejects immediately.
    this.#assertNoUnidirectionalPositiveHit(target, probeStartMs);

    let fallbackReason = null;

    if (this.#helperConnected && this.#helperCapable && this.#probeHelper) {
      const genAtStart = this.#helperGeneration;
      const seqAtStart = this.#helperState?.seq ?? 0;
      let helperRaw = null;
      let helperErr = null;
      try {
        helperRaw = await this.#probeHelper(Math.max(1, Math.min(probeTimeoutMs, Math.floor(ttlMs / 2))));
      } catch (err) {
        helperErr = err;
      }
      const afterProbeMs = this.#nowMs();
      const parsedHelper = validateSecurityPromptState(helperRaw);

      if (this.#helperGeneration === genAtStart && this.#helperState?.seq > seqAtStart &&
          this.#helperState.status === "unknown" &&
          (!parsedHelper || parsedHelper.seq < this.#helperState.seq)) {
        throw makeSecurityPromptUnverifiedError({ source: "desktop_helper", reason: "helper_state_invalidated" });
      }

      if (
        !helperErr &&
        this.#helperConnected &&
        this.#helperGeneration === genAtStart &&
        parsedHelper
      ) {
        if (this.#helperState && parsedHelper.seq < this.#helperState.seq) {
          throw makeSecurityPromptUnverifiedError({ source: "desktop_helper", reason: "stale_probe" });
        }
        this.#helperState = {
          ...parsedHelper,
          receivedAtMs: afterProbeMs,
          generation: genAtStart,
        };
        this.#rememberProtectedState("desktop_helper", this.#helperState);
        const evalRes = evaluatePromptStateAgainstTarget(parsedHelper, target);
        if (evalRes.decision === "protected") {
          throw makeSecurityPromptProtectedError({
            source: "desktop_helper",
            reason: evalRes.reason,
            matchedEntries: evalRes.matchedEntries,
            seq: parsedHelper.seq,
          });
        }
        // Re-check unidirectional safety across JXA state too.
        this.#assertNoUnidirectionalPositiveHit(target, afterProbeMs);

        if (evalRes.decision === "safe") {
          if (afterProbeMs > deadlineMs) {
            throw makeSecurityPromptUnverifiedError({
              source: "desktop_helper",
              reason: "probe_ttl_exceeded",
              elapsedMs: afterProbeMs - probeStartMs,
            });
          }
          return {
            source: "desktop_helper",
            generation: genAtStart,
            seq: parsedHelper.seq,
            probeStartMs,
            deadlineMs,
            pauseEpoch: options.pauseEpoch ?? null,
            target,
          };
        }
        fallbackReason = parsedHelper.reason || "helper_unknown";
      } else {
        fallbackReason = helperErr?.code || helperErr?.message || "helper_probe_failed";
      }

      if (fallbackReason === "locked") {
        throw makeSecurityPromptUnverifiedError({
          source: "desktop_helper",
          reason: "locked",
        });
      }
    } else {
      fallbackReason = !this.#helperConnected
        ? "helper_disconnected"
        : (!this.#helperCapable ? "helper_incapable" : "helper_probe_missing");
    }

    // Fallback to synchronous/budgeted read-only JXA probe only if Helper could not verify.
    if (this.#probeJxa) {
      const elapsedBeforeJxa = this.#nowMs() - probeStartMs;
      const remainingTimeout = Math.min(probeTimeoutMs - elapsedBeforeJxa, deadlineMs - this.#nowMs());
      if (remainingTimeout <= 0) {
        throw makeSecurityPromptUnverifiedError({ source: "none", reason: "probe_ttl_exceeded" });
      }
      let jxaRaw = null;
      let jxaErr = null;
      const helperSeqAtStart = this.#helperState?.seq ?? 0;
      const helperGenerationAtStart = this.#helperGeneration;
      const helperConnectedAtStart = this.#helperConnected;
      try {
        jxaRaw = await this.#probeJxa(remainingTimeout);
      } catch (err) {
        jxaErr = err;
      }
      const afterJxaMs = this.#nowMs();
      const parsedJxa = validateSecurityPromptState(jxaRaw);
      if ((this.#helperState?.seq ?? 0) !== helperSeqAtStart ||
          this.#helperGeneration !== helperGenerationAtStart ||
          this.#helperConnected !== helperConnectedAtStart) {
        throw makeSecurityPromptUnverifiedError({ source: "desktop_helper", reason: "helper_state_invalidated" });
      }
      if (!jxaErr && parsedJxa) {
        this.#jxaState = {
          ...parsedJxa,
          receivedAtMs: afterJxaMs,
        };
        this.#rememberProtectedState("jxa", this.#jxaState);
        const evalRes = evaluatePromptStateAgainstTarget(parsedJxa, target);
        if (evalRes.decision === "protected") {
          throw makeSecurityPromptProtectedError({
            source: "jxa",
            reason: evalRes.reason,
            matchedEntries: evalRes.matchedEntries,
            seq: parsedJxa.seq,
          });
        }
        this.#assertNoUnidirectionalPositiveHit(target, afterJxaMs);

        if (evalRes.decision === "safe") {
          if (afterJxaMs > deadlineMs) {
            throw makeSecurityPromptUnverifiedError({
              source: "jxa",
              reason: "probe_ttl_exceeded",
              elapsedMs: afterJxaMs - probeStartMs,
            });
          }
          return {
            source: "jxa",
            generation: null,
            seq: parsedJxa.seq,
            helperSeq: helperSeqAtStart,
            helperGeneration: helperGenerationAtStart,
            helperConnected: helperConnectedAtStart,
            probeStartMs,
            deadlineMs,
            pauseEpoch: options.pauseEpoch ?? null,
            target,
          };
        }
        fallbackReason = parsedJxa.reason || fallbackReason;
      } else {
        fallbackReason = jxaErr?.code || jxaErr?.message || fallbackReason || "jxa_probe_failed";
      }
    }

    throw makeSecurityPromptUnverifiedError({
      source: "none",
      reason: fallbackReason || "unverified",
      elapsedMs: this.#nowMs() - probeStartMs,
    });
  }

  assertPermitValidSync(permit, currentOptions = {}) {
    if (!permit || typeof permit !== "object") {
      throw makeSecurityPromptUnverifiedError({ reason: "missing_permit" });
    }
    const nowMs = this.#nowMs();
    if (nowMs > permit.deadlineMs) {
      throw makeSecurityPromptUnverifiedError({
        source: permit.source,
        reason: "permit_expired",
        elapsedMs: nowMs - permit.probeStartMs,
      });
    }
    if (
      currentOptions.pauseEpoch !== undefined &&
      currentOptions.pauseEpoch !== null &&
      permit.pauseEpoch !== null &&
      currentOptions.pauseEpoch !== permit.pauseEpoch
    ) {
      throw makeSecurityPromptUnverifiedError({
        source: permit.source,
        reason: "pause_epoch_changed",
      });
    }

    // Unidirectional safety check against latest known states from both channels.
    this.#assertNoUnidirectionalPositiveHit(permit.target, nowMs);

    if (permit.source === "desktop_helper") {
      if (!this.#helperConnected || !this.#helperCapable || this.#helperGeneration !== permit.generation) {
        throw makeSecurityPromptUnverifiedError({
          source: "desktop_helper",
          reason: "helper_connection_changed",
        });
      }
      if (!this.#helperState || this.#helperState.generation !== permit.generation) {
        throw makeSecurityPromptUnverifiedError({
          source: "desktop_helper",
          reason: "helper_state_missing",
        });
      }
      if (this.#helperState.seq !== permit.seq) {
        throw makeSecurityPromptUnverifiedError({ source: "desktop_helper", reason: "helper_state_changed" });
      }
      const evalRes = evaluatePromptStateAgainstTarget(this.#helperState, permit.target);
      if (evalRes.decision === "protected") {
        throw makeSecurityPromptProtectedError({
          source: "desktop_helper",
          reason: evalRes.reason,
          matchedEntries: evalRes.matchedEntries,
          seq: this.#helperState.seq,
        });
      }
      if (evalRes.decision !== "safe") {
        throw makeSecurityPromptUnverifiedError({
          source: "desktop_helper",
          reason: evalRes.reason || "helper_state_invalidated",
        });
      }
    } else if (permit.source === "jxa") {
      if ((this.#helperState?.seq ?? 0) !== permit.helperSeq ||
          this.#helperGeneration !== permit.helperGeneration ||
          this.#helperConnected !== permit.helperConnected) {
        throw makeSecurityPromptUnverifiedError({ source: "desktop_helper", reason: "helper_state_changed" });
      }
      if (!this.#jxaState) {
        throw makeSecurityPromptUnverifiedError({
          source: "jxa",
          reason: "jxa_state_missing",
        });
      }
      const evalRes = evaluatePromptStateAgainstTarget(this.#jxaState, permit.target);
      if (evalRes.decision === "protected") {
        throw makeSecurityPromptProtectedError({
          source: "jxa",
          reason: evalRes.reason,
          matchedEntries: evalRes.matchedEntries,
          seq: this.#jxaState.seq,
        });
      }
      if (evalRes.decision !== "safe") {
        throw makeSecurityPromptUnverifiedError({
          source: "jxa",
          reason: evalRes.reason || "jxa_state_invalidated",
        });
      }
      // If Helper pushed locked/unknown while active during JXA permit, also refuse.
      if (
        this.#helperConnected &&
        this.#helperState &&
        this.#helperState.status === "unknown" &&
        this.#helperState.reason === "locked"
      ) {
        throw makeSecurityPromptUnverifiedError({
          source: "desktop_helper",
          reason: "locked",
        });
      }
    } else {
      throw makeSecurityPromptUnverifiedError({ reason: "invalid_permit_source" });
    }
  }
}
