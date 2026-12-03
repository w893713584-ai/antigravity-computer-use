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
  #mutationAttempts = 0;
  #dispatchUnknown = 0;
  #promptRefusals = 0;
  #readbackFirstMs = createLatencyHistogram();
  #transitionRetryCount = 0;
  #transitionRetryWaitMs = createLatencyHistogram();
  #verifyDurationMs = createLatencyHistogram();
  #verifySamples = 0;
  #verifyOutcomeCounts = {
    satisfied: 0,
    unsatisfied: 0,
    unknown: 0,
    invalid_args: 0,
    error: 0,
  };
  #hotTargetAtDispatch = 0;
  #hotTargetUnavailable = 0;
  #rendererCoverageCounts = {
    complete: 0,
    partial: 0,
    unrealized: 0,
    untrusted: 0,
    unavailable: 0,
  };
  #nativeDialogTransitionCount = 0;

  recordDispatchAttempt() {
    this.#mutationAttempts += 1;
  }

  recordDispatchUnknown() {
    this.#dispatchUnknown += 1;
  }

  recordPromptRefusal() {
    this.#promptRefusals += 1;
  }

  recordReadbackFirst(durationMs) {
    recordHistogram(this.#readbackFirstMs, durationMs);
  }

  recordTransitionRetry(waitMs = 0) {
    this.#transitionRetryCount += 1;
    recordHistogram(this.#transitionRetryWaitMs, waitMs);
  }

  recordVerify({ durationMs = null, samples = 0, status = "unknown" } = {}) {
    if (durationMs !== null && durationMs !== undefined) {
      recordHistogram(this.#verifyDurationMs, durationMs);
    }
    const sampleCount = Number(samples);
    if (Number.isFinite(sampleCount) && sampleCount > 0) {
      this.#verifySamples += Math.trunc(sampleCount);
    }
    const key = Object.hasOwn(this.#verifyOutcomeCounts, status) ? status : "unknown";
    this.#verifyOutcomeCounts[key] += 1;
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
    return {
      mutationAttempts: this.#mutationAttempts,
      dispatchUnknown: this.#dispatchUnknown,
      promptRefusals: this.#promptRefusals,
      readbackFirstMs: cloneHistogram(this.#readbackFirstMs),
      transitionRetryCount: this.#transitionRetryCount,
      transitionRetryWaitMs: cloneHistogram(this.#transitionRetryWaitMs),
      verifyDurationMs: cloneHistogram(this.#verifyDurationMs),
      verifySamples: this.#verifySamples,
      verifyOutcomeCounts: { ...this.#verifyOutcomeCounts },
      hotTargetAtDispatch: this.#hotTargetAtDispatch,
      hotTargetUnavailable: this.#hotTargetUnavailable,
      rendererCoverageCounts: { ...this.#rendererCoverageCounts },
      nativeDialogTransitionCount: this.#nativeDialogTransitionCount,
    };
  }
}
