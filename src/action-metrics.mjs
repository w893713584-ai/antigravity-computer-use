/**
 * Low-cardinality, in-process telemetry for action reliability, readback/verify latency,
 * hot-target retention, and renderer/dialog coverage (P2 `actionMetricsV1`).
 *
 * Strictly privacy-safe & side-effect-free: never stores AX text, element paths,
 * URLs, window titles, keystrokes, or triggers video/pixel capture.
 */

export const ACTION_METRIC_LATENCY_BUCKETS_MS = Object.freeze([
  10, 25, 50, 100, 220, 400, 1000, 2500, 10000,
]);

export const ACTION_METRIC_UNKNOWN_REASONS = Object.freeze([
  "unrealized_content",
  "node_limit",
  "time_limit",
  "row_limit",
  "byte_limit",
  "ax_read_error",
  "untrusted_source",
  "target_mismatch",
  "insufficient_stable_samples",
  "observation_unavailable",
  "aborted",
  "other",
]);

export const SAME_WINDOW_REJECT_CODES = Object.freeze(
  new Set([
    "unproven_same_window",
    "unproven_single_window",
    "UNPROVEN_SAME_WINDOW",
  ])
);

export function isSameWindowRejectPayload(payload) {
  if (!payload || typeof payload !== "object") return false;
  const code = typeof payload.code === "string" ? payload.code.trim() : "";
  const reason = typeof payload.reason === "string" ? payload.reason.trim() : "";
  const failureReason =
    typeof payload.failureReason === "string" ? payload.failureReason.trim() : "";
  return (
    SAME_WINDOW_REJECT_CODES.has(code) ||
    SAME_WINDOW_REJECT_CODES.has(reason) ||
    SAME_WINDOW_REJECT_CODES.has(failureReason)
  );
}

export function normalizeDispatchCoverageTarget(target = null) {
  const pid = Number(target?.pid || 0);
  const windowId = Number(target?.windowId ?? target?.wid ?? 0);
  const processToken =
    typeof target?.processToken === "string" && target.processToken.trim()
      ? target.processToken.trim()
      : null;
  const normalizedPid = Number.isInteger(pid) && pid > 0 ? pid : null;
  const normalizedWid = Number.isInteger(windowId) && windowId > 0 ? windowId : null;
  return {
    pid: normalizedPid,
    windowId: normalizedWid,
    processToken,
    targetKnown: Boolean(normalizedPid && normalizedWid && processToken),
  };
}

export function recordDispatchAttemptWithCoverage(
  actionMetrics,
  { target = null, hasLiveStreamForTarget = null } = {}
) {
  if (!actionMetrics || typeof actionMetrics.recordDispatchAttempt !== "function") return;
  const norm = normalizeDispatchCoverageTarget(target);
  const hasLiveStream =
    norm.targetKnown && typeof hasLiveStreamForTarget === "function"
      ? Boolean(
          hasLiveStreamForTarget({
            pid: norm.pid,
            processToken: norm.processToken,
            windowId: norm.windowId,
          })
        )
      : false;
  actionMetrics.recordDispatchAttempt({
    targetKnown: norm.targetKnown,
    hasLiveStream,
  });
}

function createLatencyHistogram() {
  return {
    buckets: [...ACTION_METRIC_LATENCY_BUCKETS_MS],
    counts: new Array(ACTION_METRIC_LATENCY_BUCKETS_MS.length + 1).fill(0),
    count: 0,
    sumMs: 0,
    maxMs: 0,
  };
}

function recordHistogram(hist, rawMs) {
  if (rawMs === null || rawMs === undefined || typeof rawMs === "boolean") return;
  const num = Number(rawMs);
  if (!Number.isFinite(num) || num < 0) return;
  const ms = Math.round(num);
  let idx = ACTION_METRIC_LATENCY_BUCKETS_MS.length;
  for (let i = 0; i < ACTION_METRIC_LATENCY_BUCKETS_MS.length; i += 1) {
    if (ms <= ACTION_METRIC_LATENCY_BUCKETS_MS[i]) {
      idx = i;
      break;
    }
  }
  hist.counts[idx] += 1;
  hist.count += 1;
  hist.sumMs += ms;
  if (ms > hist.maxMs) {
    hist.maxMs = ms;
  }
}

function cloneHistogram(hist) {
  return {
    buckets: [...hist.buckets],
    counts: [...hist.counts],
    count: hist.count,
    sumMs: hist.sumMs,
    maxMs: hist.maxMs,
  };
}

export function classifyRendererCoverage(obsOrEval = null) {
  if (!obsOrEval || typeof obsOrEval !== "object") return "unavailable";
  const evalComplete = typeof obsOrEval.complete === "boolean" ? obsOrEval.complete : null;
  const obs = obsOrEval.observation && typeof obsOrEval.observation === "object"
    ? obsOrEval.observation
    : obsOrEval;
  if (obs.ok === false) return "unavailable";
  if (obs.sourceTrusted === false) return "untrusted";
  const reasons = Array.isArray(obs.incompleteReasons) ? obs.incompleteReasons : [];
  if (reasons.includes("unrealized_content")) return "unrealized";
  if (
    evalComplete === false ||
    obs.complete === false ||
    obs.walk_complete === false ||
    obs.elements_complete === false ||
    obs.observations_truncated === true ||
    reasons.length > 0
  ) {
    return "partial";
  }
  return "complete";
}

export class ActionMetricsRegistry {
  #brokerBootId = null;
  #getStaleRefCount = null;
  #mutationAttempts = 0;
  #dispatchUnknown = 0;
  #promptRefusals = 0;
  #postActionWaitMs = createLatencyHistogram();
  #readbackFirstMs = createLatencyHistogram();
  #transitionRetryCount = 0;
  #transitionRetrySleepMs = createLatencyHistogram();
  #readbackRetryReadMs = createLatencyHistogram();
  // Includes transition retry sleep + second readback duration for backward compatibility.
  #transitionRetryWaitMs = createLatencyHistogram();
  #actionE2eMs = createLatencyHistogram();
  #verifyDurationMs = createLatencyHistogram();
  #verifySamples = 0;
  #firstSampleHit = 0;
  #verifyOutcomeCounts = {
    satisfied: 0,
    unsatisfied: 0,
    unknown: 0,
    invalid_args: 0,
    error: 0,
  };
  #verifyBySource = {
    act: { calls: 0, firstSampleHit: 0, unknown: 0 },
    repl: { calls: 0, firstSampleHit: 0, unknown: 0 },
    verify_state: { calls: 0, firstSampleHit: 0, unknown: 0 },
  };
  #unknownReasons = Object.fromEntries(ACTION_METRIC_UNKNOWN_REASONS.map((key) => [key, 0]));
  #hotTargetAtDispatch = 0;
  #hotTargetUnavailable = 0;
  #liveStreamAtDispatch = 0;
  #noLiveStreamAtDispatch = 0;
  #dispatchTargetUnknown = 0;
  #sameWindowRejectCount = 0;
  #rendererCoverageCounts = {
    complete: 0,
    partial: 0,
    unrealized: 0,
    untrusted: 0,
    unavailable: 0,
  };
  #nativeDialogTransitionCount = 0;

  constructor({ brokerBootId = null, getStaleRefCount = null } = {}) {
    this.bindRuntime({ brokerBootId, getStaleRefCount });
  }

  bindRuntime({ brokerBootId = undefined, getStaleRefCount = undefined } = {}) {
    if (brokerBootId !== undefined) {
      this.#brokerBootId = typeof brokerBootId === "string" && brokerBootId ? brokerBootId : null;
    }
    if (getStaleRefCount !== undefined) {
      this.#getStaleRefCount = typeof getStaleRefCount === "function" ? getStaleRefCount : null;
    }
  }

  recordDispatchAttempt({ targetKnown = undefined, hasLiveStream = undefined } = {}) {
    this.#mutationAttempts += 1;
    if (targetKnown === false) {
      this.#dispatchTargetUnknown += 1;
      this.#noLiveStreamAtDispatch += 1;
      return;
    }
    if (hasLiveStream === true) {
      this.#liveStreamAtDispatch += 1;
    } else {
      this.#noLiveStreamAtDispatch += 1;
    }
  }

  recordDispatchUnknown() {
    this.#dispatchUnknown += 1;
  }

  recordPromptRefusal() {
    this.#promptRefusals += 1;
  }

  recordPostActionWait(durationMs) {
    recordHistogram(this.#postActionWaitMs, durationMs);
  }

  recordReadbackFirst(durationMs) {
    recordHistogram(this.#readbackFirstMs, durationMs);
  }

  recordTransitionRetrySleep(durationMs) {
    recordHistogram(this.#transitionRetrySleepMs, durationMs);
  }

  recordReadbackRetryRead(durationMs) {
    recordHistogram(this.#readbackRetryReadMs, durationMs);
  }

  // `waitMs` includes retry sleep + retry readback duration; use `recordTransitionRetrySleep` /
  // `recordReadbackRetryRead` for separated timings.
  recordTransitionRetry(waitMs = 0) {
    this.#transitionRetryCount += 1;
    recordHistogram(this.#transitionRetryWaitMs, waitMs);
  }

  recordActionE2e(durationMs) {
    recordHistogram(this.#actionE2eMs, durationMs);
  }

  recordSameWindowReject(payloadOrFlag = true) {
    if (payloadOrFlag === true || isSameWindowRejectPayload(payloadOrFlag)) {
      this.#sameWindowRejectCount += 1;
      return true;
    }
    return false;
  }

  recordVerify({
    durationMs = null,
    samples = 0,
    status = "unknown",
    source = null,
    unknownReason = null,
  } = {}) {
    if (durationMs !== null && durationMs !== undefined) {
      recordHistogram(this.#verifyDurationMs, durationMs);
    }
    const sampleCount = Number(samples);
    const validSamples =
      Number.isFinite(sampleCount) && sampleCount > 0 ? Math.trunc(sampleCount) : 0;
    if (validSamples > 0) {
      this.#verifySamples += validSamples;
    }
    const key = Object.hasOwn(this.#verifyOutcomeCounts, status) ? status : "unknown";
    this.#verifyOutcomeCounts[key] += 1;

    const isFirstSampleHit = key === "satisfied" && validSamples === 1;
    if (isFirstSampleHit) {
      this.#firstSampleHit += 1;
    }
    if (typeof source === "string" && Object.hasOwn(this.#verifyBySource, source)) {
      const bucket = this.#verifyBySource[source];
      bucket.calls += 1;
      if (isFirstSampleHit) {
        bucket.firstSampleHit += 1;
      }
      if (key === "unknown") {
        bucket.unknown += 1;
      }
    }
    if (key === "unknown") {
      const reasonKey =
        typeof unknownReason === "string" && Object.hasOwn(this.#unknownReasons, unknownReason)
          ? unknownReason
          : "other";
      this.#unknownReasons[reasonKey] += 1;
    }
  }

  recordHotTarget(available) {
    if (available) {
      this.#hotTargetAtDispatch += 1;
    } else {
      this.#hotTargetUnavailable += 1;
    }
  }

  recordRendererCoverage(bucketOrObs) {
    const bucket =
      typeof bucketOrObs === "string" && Object.hasOwn(this.#rendererCoverageCounts, bucketOrObs)
        ? bucketOrObs
        : classifyRendererCoverage(bucketOrObs);
    this.#rendererCoverageCounts[bucket] += 1;
  }

  recordNativeDialogTransition() {
    this.#nativeDialogTransitionCount += 1;
  }

  snapshot() {
    const rawStale = Number(this.#getStaleRefCount?.() ?? 0);
    const staleRefCount =
      Number.isFinite(rawStale) && rawStale > 0 ? Math.trunc(rawStale) : 0;
    return {
      brokerBootId: this.#brokerBootId,
      mutationAttempts: this.#mutationAttempts,
      dispatchUnknown: this.#dispatchUnknown,
      promptRefusals: this.#promptRefusals,
      postActionWaitMs: cloneHistogram(this.#postActionWaitMs),
      readbackFirstMs: cloneHistogram(this.#readbackFirstMs),
      transitionRetryCount: this.#transitionRetryCount,
      transitionRetrySleepMs: cloneHistogram(this.#transitionRetrySleepMs),
      readbackRetryReadMs: cloneHistogram(this.#readbackRetryReadMs),
      transitionRetryWaitMs: cloneHistogram(this.#transitionRetryWaitMs),
      actionE2eMs: cloneHistogram(this.#actionE2eMs),
      verifyDurationMs: cloneHistogram(this.#verifyDurationMs),
      verifySamples: this.#verifySamples,
      firstSampleHit: this.#firstSampleHit,
      verifyOutcomeCounts: { ...this.#verifyOutcomeCounts },
      verifyBySource: {
        act: { ...this.#verifyBySource.act },
        repl: { ...this.#verifyBySource.repl },
        verify_state: { ...this.#verifyBySource.verify_state },
      },
      unknownReasons: { ...this.#unknownReasons },
      hotTargetAtDispatch: this.#hotTargetAtDispatch,
      hotTargetUnavailable: this.#hotTargetUnavailable,
      liveStreamAtDispatch: this.#liveStreamAtDispatch,
      noLiveStreamAtDispatch: this.#noLiveStreamAtDispatch,
      dispatchTargetUnknown: this.#dispatchTargetUnknown,
      sameWindowRejectCount: this.#sameWindowRejectCount,
      staleRefCount,
      rendererCoverageCounts: { ...this.#rendererCoverageCounts },
      nativeDialogTransitionCount: this.#nativeDialogTransitionCount,
    };
  }
}
