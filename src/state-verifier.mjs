import { ACTION_METRIC_UNKNOWN_REASONS } from "./action-metrics.mjs";
import {
  OBSERVATION_INCOMPLETE_REASONS,
  evaluateWindowObservationCompleteness,
} from "./app-snapshot-registry.mjs";
import { isTakeoverAbortedError } from "./takeover-controller.mjs";

export const MAX_VERIFIER_PREDICATES = 8;
export const MAX_ANY_TEXT_TERMS = 8;
export const DEFAULT_VERIFY_TIMEOUT_MS = 1500;
export const MAX_VERIFY_TIMEOUT_MS = 10_000;
export const MAX_STABLE_SAMPLES = 5;

const POSITIVE_INT_LIMIT_32 = 4_294_967_295;
const POSITIVE_INT_LIMIT_31 = 2_147_483_647;

function createInvalidArgsError(message) {
  const err = new Error(`[INVALID_ARGS] ${message}`);
  err.code = "INVALID_ARGS";
  return err;
}

function normalizeRoleToken(role) {
  return String(role || "")
    .trim()
    .replace(/^ax/iu, "")
    .replace(/[\s_-]+/gu, "")
    .toLowerCase();
}

function rolesMatch(expectedRole, observedRole) {
  const rawExp = String(expectedRole || "").trim();
  const rawObs = String(observedRole || "").trim();
  if (!rawExp || !rawObs) return false;
  if (rawExp.toLowerCase() === rawObs.toLowerCase()) return true;
  const normExp = normalizeRoleToken(rawExp);
  const normObs = normalizeRoleToken(rawObs);
  return Boolean(normExp && normExp === normObs);
}

function textMatches(candidate, needle, matchMode) {
  if (typeof candidate !== "string" || candidate.length === 0) return false;
  return matchMode === "equals" ? candidate === needle : candidate.includes(needle);
}

function observationRowMatchesText(row, needle, matchMode) {
  if (!row || row.redacted === true) return false;
  return (
    textMatches(row.text, needle, matchMode) ||
    textMatches(row.title, needle, matchMode) ||
    textMatches(row.description, needle, matchMode) ||
    textMatches(row.value, needle, matchMode)
  );
}

function elementRowMatches(el, expectedRole, expectedName) {
  if (!el || !rolesMatch(expectedRole, el.role)) return false;
  if (expectedName === undefined) return true;
  if (el.redacted === true) {
    return (
      el.title === expectedName ||
      el.description === expectedName ||
      el.identifier === expectedName
    );
  }
  return (
    el.title === expectedName ||
    el.description === expectedName ||
    el.value === expectedName ||
    el.identifier === expectedName
  );
}

export function normalizeExpectedTarget(rawTarget, explicitWindowId = undefined) {
  let target = null;
  if (rawTarget !== undefined && rawTarget !== null) {
    if (typeof rawTarget !== "object" || Array.isArray(rawTarget)) {
      throw createInvalidArgsError("expectedTarget must be a plain object.");
    }
    const bundleId = typeof rawTarget.bundleId === "string" ? rawTarget.bundleId.trim() : "";
    const processToken =
      typeof rawTarget.processToken === "string" ? rawTarget.processToken.trim() : "";
    const pid = Number(rawTarget.pid);
    const windowId = Number(rawTarget.windowId);
    if (!bundleId || bundleId.length > 200) {
      throw createInvalidArgsError("expectedTarget.bundleId must be a non-empty string <= 200 chars.");
    }
    if (!Number.isSafeInteger(pid) || pid < 1 || pid > POSITIVE_INT_LIMIT_31) {
      throw createInvalidArgsError("expectedTarget.pid must be a positive 31-bit integer.");
    }
    if (!processToken || processToken.length > 96) {
      throw createInvalidArgsError(
        "expectedTarget.processToken must be a non-empty string <= 96 chars."
      );
    }
    if (!Number.isSafeInteger(windowId) || windowId < 1 || windowId > POSITIVE_INT_LIMIT_32) {
      throw createInvalidArgsError("expectedTarget.windowId must be a positive uint32 integer.");
    }
    target = { bundleId, pid, processToken, windowId };
  }

  let parsedWid = null;
  if (explicitWindowId !== undefined && explicitWindowId !== null) {
    if (typeof explicitWindowId === "boolean" || explicitWindowId === "") {
      throw createInvalidArgsError("windowId must be a positive integer.");
    }
    const wid = Number(explicitWindowId);
    if (!Number.isSafeInteger(wid) || wid < 1 || wid > POSITIVE_INT_LIMIT_32) {
      throw createInvalidArgsError("windowId must be a positive uint32 integer.");
    }
    parsedWid = wid;
  }

  if (parsedWid !== null && target && target.windowId !== parsedWid) {
    throw createInvalidArgsError(
      `Conflicting windowId (${parsedWid}) and expectedTarget.windowId (${target.windowId}).`
    );
  }

  return {
    expectedTarget: target,
    windowId: target?.windowId ?? parsedWid ?? null,
  };
}

export function validatePredicates(predicates) {
  if (!Array.isArray(predicates) || predicates.length === 0) {
    throw createInvalidArgsError("predicates must be a non-empty array of 1..8 items.");
  }
  if (predicates.length > MAX_VERIFIER_PREDICATES) {
    throw createInvalidArgsError(
      `predicates supports at most ${MAX_VERIFIER_PREDICATES} items (got ${predicates.length}).`
    );
  }
  return predicates.map((p, idx) => {
    if (!p || typeof p !== "object" || Array.isArray(p)) {
      throw createInvalidArgsError(`predicates[${idx}] must be an object.`);
    }
    if (p.kind === "text") {
      if (p.match !== "contains" && p.match !== "equals") {
        throw createInvalidArgsError(`predicates[${idx}].match must be "contains" or "equals".`);
      }
      if (typeof p.text !== "string" || p.text.length === 0) {
        throw createInvalidArgsError(`predicates[${idx}].text must be a non-empty string.`);
      }
      if (typeof p.present !== "boolean") {
        throw createInvalidArgsError(`predicates[${idx}].present must be a boolean.`);
      }
      return { kind: "text", match: p.match, text: p.text, present: p.present };
    }
    if (p.kind === "element") {
      if (typeof p.role !== "string" || p.role.trim().length === 0) {
        throw createInvalidArgsError(`predicates[${idx}].role must be a non-empty string.`);
      }
      if (p.name !== undefined && (typeof p.name !== "string" || p.name.length === 0)) {
        throw createInvalidArgsError(`predicates[${idx}].name must be a non-empty string.`);
      }
      if (typeof p.present !== "boolean") {
        throw createInvalidArgsError(`predicates[${idx}].present must be a boolean.`);
      }
      return {
        kind: "element",
        role: p.role.trim(),
        ...(p.name !== undefined ? { name: p.name } : {}),
        present: p.present,
      };
    }
    if (p.kind === "window_title") {
      if (p.match !== "contains" && p.match !== "equals") {
        throw createInvalidArgsError(`predicates[${idx}].match must be "contains" or "equals".`);
      }
      if (typeof p.text !== "string" || p.text.length === 0) {
        throw createInvalidArgsError(`predicates[${idx}].text must be a non-empty string.`);
      }
      return { kind: "window_title", match: p.match, text: p.text };
    }
    if (p.kind === "any_text") {
      if (p.match !== "contains" && p.match !== "equals") {
        throw createInvalidArgsError(`predicates[${idx}].match must be "contains" or "equals".`);
      }
      if (
        !Array.isArray(p.texts) ||
        p.texts.length === 0 ||
        p.texts.length > MAX_ANY_TEXT_TERMS ||
        !p.texts.every((t) => typeof t === "string" && t.length > 0)
      ) {
        throw createInvalidArgsError(
          `predicates[${idx}].texts must be an array of 1..${MAX_ANY_TEXT_TERMS} non-empty strings.`
        );
      }
      return { kind: "any_text", match: p.match, texts: [...p.texts] };
    }
    throw createInvalidArgsError(`Unsupported predicate kind: ${String(p.kind)}.`);
  });
}

export function validateVerifyStateArgs(options = {}) {
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    throw createInvalidArgsError("verifyState expects an options object.");
  }
  const { expectedTarget, windowId } = normalizeExpectedTarget(
    options.expectedTarget,
    options.windowId
  );
  const predicates = validatePredicates(options.predicates);

  let timeoutMs = DEFAULT_VERIFY_TIMEOUT_MS;
  if (options.timeoutMs !== undefined && options.timeoutMs !== null) {
    if (typeof options.timeoutMs === "boolean" || typeof options.timeoutMs !== "number") {
      throw createInvalidArgsError("timeoutMs must be a number in 0..10000.");
    }
    if (!Number.isFinite(options.timeoutMs) || options.timeoutMs < 0 || options.timeoutMs > MAX_VERIFY_TIMEOUT_MS) {
      throw createInvalidArgsError("timeoutMs must be within 0..10000.");
    }
    timeoutMs = Math.round(options.timeoutMs);
  }

  const hasNegativePredicate = predicates.some((p) => p.present === false);
  let stableSamples;
  if (options.stableSamples !== undefined && options.stableSamples !== null) {
    if (typeof options.stableSamples === "boolean" || !Number.isSafeInteger(options.stableSamples)) {
      throw createInvalidArgsError("stableSamples must be an integer in 1..5.");
    }
    if (options.stableSamples < 1 || options.stableSamples > MAX_STABLE_SAMPLES) {
      throw createInvalidArgsError("stableSamples must be within 1..5.");
    }
    if (timeoutMs === 0 && options.stableSamples > 1) {
      throw createInvalidArgsError("stableSamples > 1 is invalid when timeoutMs is 0 (single sample).");
    }
    stableSamples = options.stableSamples;
  } else {
    stableSamples = timeoutMs === 0 ? 1 : hasNegativePredicate ? 2 : 1;
  }

  return {
    expectedTarget,
    windowId,
    predicates,
    timeoutMs,
    stableSamples,
  };
}

/**
 * Convert legacy `act` `expect` specification into canonical `StateVerifier` predicates.
 */
export function legacyExpectToPredicates(expectSpec) {
  if (!expectSpec || typeof expectSpec !== "object" || Array.isArray(expectSpec)) {
    return { ok: false, reason: "INVALID_ACT_ARGS", message: "expect must be a non-empty object." };
  }
  const normalizeList = (v, fieldName) => {
    if (v === undefined || v === null) return { ok: true, terms: [] };
    if (typeof v === "string") {
      const t = v.trim();
      return { ok: true, terms: t ? [t] : [] };
    }
    if (Array.isArray(v)) {
      if (!v.every((s) => typeof s === "string")) {
        return { ok: false, message: `${fieldName} array items must be strings.` };
      }
      return { ok: true, terms: v.map((s) => s.trim()).filter(Boolean) };
    }
    return { ok: false, message: `${fieldName} must be a string or string array.` };
  };

  const titleRes = normalizeList(expectSpec.window_title_contains, "expect.window_title_contains");
  const allRes = normalizeList(expectSpec.all_text, "expect.all_text");
  const anyRes = normalizeList(expectSpec.any_text, "expect.any_text");
  const vanishRes = normalizeList(expectSpec.text_disappears, "expect.text_disappears");
  for (const res of [titleRes, allRes, anyRes, vanishRes]) {
    if (!res.ok) {
      return { ok: false, reason: "INVALID_ACT_ARGS", message: res.message };
    }
  }
  const titleTerms = titleRes.terms;
  const allTerms = allRes.terms;
  const anyTerms = anyRes.terms;
  const vanishTerms = vanishRes.terms;

  if (anyTerms.length > MAX_ANY_TEXT_TERMS) {
    return {
      ok: false,
      reason: "INVALID_ACT_ARGS",
      message: `expect.any_text supports at most ${MAX_ANY_TEXT_TERMS} items (got ${anyTerms.length}).`,
    };
  }

  const predicates = [];
  for (const text of titleTerms) {
    predicates.push({ kind: "window_title", match: "contains", text });
  }
  for (const text of allTerms) {
    predicates.push({ kind: "text", match: "contains", text, present: true });
  }
  if (anyTerms.length > 0) {
    predicates.push({ kind: "any_text", match: "contains", texts: anyTerms });
  }
  for (const text of vanishTerms) {
    predicates.push({ kind: "text", match: "contains", text, present: false });
  }

  if (predicates.length === 0) {
    return {
      ok: false,
      reason: "INVALID_ACT_ARGS",
      message: "expect must contain at least one non-empty predicate clause.",
    };
  }
  if (predicates.length > MAX_VERIFIER_PREDICATES) {
    return {
      ok: false,
      reason: "INVALID_ACT_ARGS",
      message: `expect maps to at most ${MAX_VERIFIER_PREDICATES} predicates (got ${predicates.length}).`,
    };
  }

  return { ok: true, predicates };
}

/**
 * Pure single-sample evaluator: all predicates share the exact same `WindowObservation`.
 */
export function evaluateObservationPredicates(rawObs, predicates, { expectedTarget = null } = {}) {
  const { complete, reason: incompleteReason, observation: norm } =
    evaluateWindowObservationCompleteness(rawObs, expectedTarget);

  const identityBlockingReason =
    !norm.sourceTrusted
      ? norm.incompleteReasons[0] || "untrusted_source"
      : incompleteReason === "process_changed" || incompleteReason === "window_mismatch"
        ? incompleteReason
        : norm.incompleteReasons.includes("process_changed")
          ? "process_changed"
          : norm.incompleteReasons.includes("window_mismatch")
            ? "window_mismatch"
            : null;

  const hasObservations = Array.isArray(norm.observations);
  const checks = predicates.map((pred, index) => {
    if (identityBlockingReason) {
      return { index, status: "unknown", reason: identityBlockingReason };
    }

    if (pred.kind === "window_title") {
      if (norm.title !== null && textMatches(norm.title, pred.text, pred.match)) {
        return { index, status: "satisfied" };
      }
      if (norm.incompleteReasons.includes("ax_read_error") && norm.title === null) {
        return { index, status: "unknown", reason: "ax_read_error" };
      }
      return { index, status: "unsatisfied", reason: "window_title_mismatch" };
    }

    if (pred.kind === "text") {
      if (!hasObservations) {
        return { index, status: "unknown", reason: incompleteReason || "observations_missing" };
      }
      const hit = norm.observations.some((row) =>
        observationRowMatchesText(row, pred.text, pred.match)
      );
      if (hit) {
        return pred.present
          ? { index, status: "satisfied" }
          : { index, status: "unsatisfied", reason: "unexpected_text_present" };
      }
      if (!complete) {
        return { index, status: "unknown", reason: incompleteReason || "incomplete" };
      }
      return pred.present
        ? { index, status: "unsatisfied", reason: "text_not_found" }
        : { index, status: "satisfied" };
    }

    if (pred.kind === "any_text") {
      if (!hasObservations) {
        return { index, status: "unknown", reason: incompleteReason || "observations_missing" };
      }
      const hit = pred.texts.some((needle) =>
        norm.observations.some((row) => observationRowMatchesText(row, needle, pred.match))
      );
      if (hit) {
        return { index, status: "satisfied" };
      }
      if (!complete) {
        return { index, status: "unknown", reason: incompleteReason || "incomplete" };
      }
      return { index, status: "unsatisfied", reason: "text_not_found" };
    }

    if (pred.kind === "element") {
      const hit = norm.elements.some((el) => elementRowMatches(el, pred.role, pred.name));
      if (hit) {
        return pred.present
          ? { index, status: "satisfied" }
          : { index, status: "unsatisfied", reason: "unexpected_element_present" };
      }
      if (!complete) {
        return { index, status: "unknown", reason: incompleteReason || "incomplete" };
      }
      return pred.present
        ? { index, status: "unsatisfied", reason: "element_not_found" }
        : { index, status: "satisfied" };
    }

    return { index, status: "unknown", reason: "unsupported_predicate" };
  });

  let status = "satisfied";
  if (checks.some((c) => c.status === "unsatisfied")) {
    status = "unsatisfied";
  } else if (checks.some((c) => c.status === "unknown")) {
    status = "unknown";
  }

  return {
    status,
    target: norm.target,
    observation: norm,
    checks,
  };
}

function defaultSleep(ms, signal = null) {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    let timer = null;
    const onAbort = () => {
      if (timer) clearTimeout(timer);
      resolve();
    };
    timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function toPublicResult(status, target, samples, checks) {
  const cleanChecks = checks.map((c) => ({
    index: c.index,
    status: c.status,
    ...(c.reason ? { reason: c.reason } : {}),
  }));
  return {
    status,
    ...(target && target.windowId ? { target } : {}),
    samples,
    checks: cleanChecks,
  };
}

const OBSERVATION_REASON_SET = new Set(OBSERVATION_INCOMPLETE_REASONS);

const UNKNOWN_REASON_ALIAS = Object.freeze({
  unrealized_content: "unrealized_content",
  node_limit: "node_limit",
  time_limit: "time_limit",
  row_limit: "row_limit",
  byte_limit: "byte_limit",
  ax_read_error: "ax_read_error",
  untrusted_source: "untrusted_source",
  ax_untrusted: "untrusted_source",
  target_mismatch: "target_mismatch",
  window_mismatch: "target_mismatch",
  process_changed: "target_mismatch",
  insufficient_stable_samples: "insufficient_stable_samples",
  observation_unavailable: "observation_unavailable",
  no_samples: "observation_unavailable",
  observations_missing: "observation_unavailable",
  aborted: "aborted",
  cancelled: "aborted",
  paused: "aborted",
});

const SAFE_VERIFIER_CHECK_REASONS = Object.freeze(
  new Set([
    ...OBSERVATION_INCOMPLETE_REASONS,
    ...ACTION_METRIC_UNKNOWN_REASONS,
    ...Object.keys(UNKNOWN_REASON_ALIAS),
    "window_title_mismatch",
    "unexpected_text_present",
    "text_not_found",
    "unexpected_element_present",
    "element_not_found",
    "walk_incomplete",
    "elements_incomplete",
    "incomplete",
    "unsupported_predicate",
  ])
);

/**
 * Extract low-cardinality decision metadata (`unknownReason`, `verifyReason`, whitelist
 * `incompleteReasons`, and bounded sanitized `checks`) for telemetry and P1 fail payloads.
 */
export function extractVerificationDecisionSummary({
  status = "unknown",
  checks = [],
  incompleteReasons = [],
  aborted = false,
} = {}) {
  const sanitizedChecks = Array.isArray(checks)
    ? checks
        .filter((c) => c && typeof c === "object")
        .slice(0, MAX_VERIFIER_PREDICATES)
        .map((c, idx) => ({
          index: Number.isInteger(Number(c.index)) ? Number(c.index) : idx,
          status:
            c.status === "satisfied" || c.status === "unsatisfied" || c.status === "unknown"
              ? c.status
              : "unknown",
          ...(typeof c.reason === "string" && c.reason.trim()
            ? {
                reason: SAFE_VERIFIER_CHECK_REASONS.has(c.reason.trim())
                  ? c.reason.trim()
                  : "other",
              }
            : {}),
        }))
    : [];

  const cleanIncomplete = [];
  const seenIncomplete = new Set();
  const addIncomplete = (raw) => {
    const key = typeof raw === "string" ? raw.trim() : "";
    if (OBSERVATION_REASON_SET.has(key) && !seenIncomplete.has(key)) {
      seenIncomplete.add(key);
      cleanIncomplete.push(key);
    }
  };
  for (const r of Array.isArray(incompleteReasons) ? incompleteReasons : []) {
    addIncomplete(r);
  }
  for (const c of sanitizedChecks) {
    if (c.reason) addIncomplete(c.reason);
  }

  let unknownReason = null;
  if (status === "unknown") {
    const mappedReasons = new Set();
    const mapReason = (raw) => {
      const key = typeof raw === "string" ? raw.trim() : "";
      if (!key) return;
      mappedReasons.add(UNKNOWN_REASON_ALIAS[key] || "other");
    };
    for (const c of sanitizedChecks) {
      if (c.status === "unknown" && c.reason) {
        mapReason(c.reason);
      }
    }
    for (const r of cleanIncomplete) {
      mapReason(r);
    }
    if (aborted) {
      mappedReasons.add("aborted");
    }
    unknownReason =
      mappedReasons.size === 0
        ? "other"
        : ACTION_METRIC_UNKNOWN_REASONS.find((candidate) => mappedReasons.has(candidate)) || "other";
  }

  let verifyReason = null;
  if (status === "unsatisfied") {
    verifyReason = "predicate_unsatisfied";
  } else if (status === "unknown") {
    if (unknownReason === "target_mismatch") {
      verifyReason = "target_mismatch";
    } else if (unknownReason === "insufficient_stable_samples") {
      verifyReason = "insufficient_stable_samples";
    } else if (unknownReason === "observation_unavailable") {
      verifyReason = "observation_unavailable";
    } else {
      verifyReason = "incomplete_observation";
    }
  }

  return {
    status,
    unknownReason,
    verifyReason,
    incompleteReasons: cleanIncomplete,
    checks: sanitizedChecks,
  };
}

/**
 * Shared budgeted verification loop:
 * - Each iteration calls `readObservation({ remainingBudgetMs, signal })` once and evaluates all
 *   predicates against that single observation.
 * - Succeeds (`satisfied`) only after `stableSamples` consecutive satisfied samples.
 * - On deadline/abort, only complete + affirmatively violated predicates stay `unsatisfied`;
 *   insufficient `stableSamples` or incomplete/aborted checks resolve to `unknown`.
 */
export async function verifyWindowState({
  readObservation,
  windowId = undefined,
  expectedTarget = undefined,
  predicates,
  timeoutMs = DEFAULT_VERIFY_TIMEOUT_MS,
  stableSamples = undefined,
  signal = null,
  nowFn = Date.now,
  sleepFn = defaultSleep,
  pollGapsMs = [60, 120, 220, 350],
  actionMetrics = null,
  source = null,
} = {}) {
  const startAt = nowFn();
  if (typeof readObservation !== "function") {
    actionMetrics?.recordVerify({ durationMs: 0, samples: 0, status: "invalid_args", source });
    throw createInvalidArgsError("readObservation callback is required.");
  }
  let validated;
  try {
    validated = validateVerifyStateArgs({
      windowId,
      expectedTarget,
      predicates,
      timeoutMs,
      stableSamples,
    });
  } catch (err) {
    actionMetrics?.recordVerify({
      durationMs: Math.max(0, nowFn() - startAt),
      samples: 0,
      status: err?.code === "INVALID_ARGS" ? "invalid_args" : "error",
      source,
    });
    throw err;
  }

  const deadlineAt = startAt + validated.timeoutMs;
  let samples = 0;
  let consecutiveSatisfied = 0;
  let lastEval = null;
  let pollIdx = 0;
  const finishVerify = (status, target, checks, summaryMeta = {}) => {
    const summary =
      status === "unknown"
        ? extractVerificationDecisionSummary({
            status: "unknown",
            checks,
            incompleteReasons: summaryMeta.incompleteReasons || [],
            aborted: Boolean(summaryMeta.aborted),
          })
        : null;
    actionMetrics?.recordVerify({
      durationMs: Math.max(0, nowFn() - startAt),
      samples,
      status,
      source,
      unknownReason: summary?.unknownReason || null,
    });
    return toPublicResult(status, target, samples, checks);
  };

  for (;;) {
    if (signal?.aborted) break;

    const remainingBefore = validated.timeoutMs === 0 ? 450 : Math.max(40, deadlineAt - nowFn());
    let rawObs;
    try {
      rawObs = await readObservation({
        remainingBudgetMs: remainingBefore,
        signal,
      });
    } catch (err) {
      const abortedErr = Boolean(signal?.aborted || isTakeoverAbortedError(err));
      actionMetrics?.recordVerify({
        durationMs: Math.max(0, nowFn() - startAt),
        samples,
        status: abortedErr ? "unknown" : "error",
        source,
        unknownReason: abortedErr ? "aborted" : null,
      });
      throw err;
    }
    samples += 1;

    const isUnavailableObs =
      !rawObs ||
      typeof rawObs !== "object" ||
      (rawObs.ok === false &&
        rawObs.sourceTrusted !== false &&
        !(Array.isArray(rawObs.incompleteReasons) && rawObs.incompleteReasons.length > 0) &&
        !Array.isArray(rawObs.observations));
    if (isUnavailableObs) {
      const wasAborted = Boolean(signal?.aborted);
      if (!wasAborted) {
        actionMetrics?.recordRendererCoverage("unavailable");
      }
      consecutiveSatisfied = 0;
      lastEval = {
        status: "unknown",
        target: validated.expectedTarget || null,
        observation: { incompleteReasons: [] },
        checks: validated.predicates.map((_p, index) => ({
          index,
          status: "unknown",
          reason: wasAborted ? "aborted" : "observation_unavailable",
        })),
      };
      if (wasAborted) {
        break;
      }
    } else {
      const evalOut = evaluateObservationPredicates(rawObs, validated.predicates, {
        expectedTarget: validated.expectedTarget,
      });
      actionMetrics?.recordRendererCoverage(evalOut.observation);
      lastEval = evalOut;

      if (evalOut.status === "satisfied") {
        consecutiveSatisfied += 1;
        if (consecutiveSatisfied >= validated.stableSamples) {
          return finishVerify("satisfied", evalOut.target, evalOut.checks);
        }
      } else {
        consecutiveSatisfied = 0;
      }
    }

    if (validated.timeoutMs === 0 || signal?.aborted) {
      break;
    }

    const remainingAfter = deadlineAt - nowFn();
    if (remainingAfter <= 0) {
      break;
    }

    const gap = pollGapsMs[Math.min(pollIdx, pollGapsMs.length - 1)] ?? 200;
    pollIdx += 1;
    await sleepFn(Math.min(remainingAfter, gap), signal);
    if (signal?.aborted || nowFn() >= deadlineAt) {
      break;
    }
  }

  if (!lastEval) {
    const aborted = Boolean(signal?.aborted);
    const emptyChecks = validated.predicates.map((_p, index) => ({
      index,
      status: "unknown",
      reason: aborted ? "aborted" : "no_samples",
    }));
    return finishVerify("unknown", validated.expectedTarget || null, emptyChecks, { aborted });
  }

  if (lastEval.status === "unsatisfied") {
    return finishVerify("unsatisfied", lastEval.target, lastEval.checks);
  }

  if (lastEval.status === "satisfied" && consecutiveSatisfied < validated.stableSamples) {
    const unstableChecks = lastEval.checks.map((c) => ({
      index: c.index,
      status: "unknown",
      reason: "insufficient_stable_samples",
    }));
    return finishVerify("unknown", lastEval.target, unstableChecks);
  }

  return finishVerify("unknown", lastEval.target, lastEval.checks, {
    incompleteReasons: lastEval.observation?.incompleteReasons || [],
    aborted: Boolean(signal?.aborted),
  });
}
