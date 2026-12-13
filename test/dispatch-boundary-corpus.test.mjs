import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { classifyRendererCoverage } from "../src/action-metrics.mjs";
import { buildActionReceipt, validateActionReceipt } from "../src/action-receipt.mjs";
import { parseQualifiedElementRef } from "../src/headless-engine.mjs";
import { normalizeMenuLabel, validateInvokeMenuArgs } from "../src/ax-bridge.mjs";
import { isStrictlyReadOnlyToolCall } from "../src/constants.mjs";
import { isValidOutboundDeliveryMode, normalizeIngressDeliveryMode } from "../src/focus-policy-guard.mjs";
import { evaluateObservationPredicates, legacyExpectToPredicates } from "../src/state-verifier.mjs";

const FIXTURE = JSON.parse(
  readFileSync(new URL("./fixtures/dispatch-boundary-v1.json", import.meta.url), "utf8")
);

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test("M4 Corpus: production parser/router/menu/receipt/verifier boundary fixtures", () => {
  for (const tc of FIXTURE.readOnlyClassificationCases) {
    assert.equal(
      isStrictlyReadOnlyToolCall(tc.name, tc.args),
      tc.expectedStrictReadOnly,
      `read-only mismatch for ${tc.name} ${JSON.stringify(tc.args)}`
    );
  }

  for (const tc of FIXTURE.invokeMenuValidationCases) {
    const out = validateInvokeMenuArgs(tc.args);
    assert.equal(out.ok, tc.expectOk, `invoke_menu validation mismatch for ${tc.label}`);
  }
  assert.equal(
    validateInvokeMenuArgs({
      app: "com.apple.TextEdit",
      window_id: 42,
      path: ["File", "中".repeat(43)], // 129 UTF-8 bytes > 128 cap
    }).ok,
    false
  );

  for (const pair of FIXTURE.menuLabelNormalizationPairs) {
    const equal = normalizeMenuLabel(pair.a) === normalizeMenuLabel(pair.b);
    assert.equal(equal, pair.equal, `label normalization mismatch: ${pair.a} vs ${pair.b}`);
  }

  for (const dm of FIXTURE.deliveryModeCases) {
    const out = normalizeIngressDeliveryMode(dm.mode, { kind: dm.kind });
    assert.equal(out.ok, dm.expectIngressOk, `delivery mode mismatch for ${dm.mode}`);
    if (dm.expectIngressOk) {
      assert.equal(out.value, dm.expectValue);
    }
    assert.equal(isValidOutboundDeliveryMode(dm.mode, { kind: dm.kind }), dm.expectOutboundValid);
  }

  for (const oc of FIXTURE.observationCases) {
    const evalOut = evaluateObservationPredicates(oc.obs, oc.predicates, {
      expectedTarget: oc.expectedTarget || { pid: oc.obs.pid, windowId: oc.obs.windowId },
    });
    assert.equal(evalOut.status, oc.expectStatus, `status mismatch for ${oc.label}`);
    assert.equal(
      classifyRendererCoverage(evalOut.observation),
      oc.expectCoverage,
      `coverage mismatch for ${oc.label}`
    );
  }

  // Review #3 & Lean #2 invariants:
  assert.equal(
    classifyRendererCoverage({
      ok: true,
      sourceTrusted: true,
      walk_complete: false,
      elements_complete: false,
      incompleteReasons: [],
    }),
    "partial"
  );
  assert.equal(
    legacyExpectToPredicates({ any_text: ["valid", 123] }).ok,
    false
  );
});

test("M4 Corpus: deterministic seeded variant generator preserves fail-closed invariants", () => {
  const rng = mulberry32(FIXTURE.seed);
  const dispatches = ["not_sent", "sent_unknown", "sent"];
  const effects = ["not_checked", "unconfirmed", "verified"];

  for (let i = 0; i < 48; i += 1) {
    // 1. Seeded ref parser boundaries
    const snapN = Math.floor(rng() * 50) + 1;
    const elemIdx = Math.floor(rng() * 500);
    const pinnedRef = `@s${snapN}:${elemIdx}`;
    const parsedPinned = parseQualifiedElementRef(pinnedRef);
    assert.equal(parsedPinned.ok, true);
    assert.equal(parsedPinned.snapshotId, `s${snapN}`);
    assert.equal(parsedPinned.rawIndex, String(elemIdx));

    // Mismatched explicit snapshot_id must always fail closed
    const parsedMismatch = parseQualifiedElementRef(pinnedRef, `s${snapN + 1}`);
    assert.equal(parsedMismatch.ok, false);
    assert.equal(parsedMismatch.errorCode, "INVALID_ARGS");

    // 2. Seeded ActionReceipt fail-closed invariants
    const dispatch = dispatches[Math.floor(rng() * dispatches.length)];
    const effect = effects[Math.floor(rng() * effects.length)];
    const receipt = buildActionReceipt({
      dispatch,
      effect,
      route: "click:window_post",
      target: { bundleId: "com.example.App", pid: 100 + i, windowId: 200 + i },
    });
    const validatedReceipt = validateActionReceipt(receipt);
    assert.equal(validatedReceipt.dispatch, dispatch);
    assert.equal(receipt.safeToRetry, false);
    if (dispatch !== "sent") {
      assert.equal(receipt.effect, "not_checked");
    }

    // 3. Seeded Unicode + ellipsis equivalence vs ASCII length caps
    const prefix = `Item_${i}_${rng() > 0.5 ? "Caf\u00e9" : "Cafe\u0301"}`;
    assert.equal(
      normalizeMenuLabel(`  ${prefix}...  `),
      normalizeMenuLabel(`${prefix}\u2026`)
    );
  }
});
