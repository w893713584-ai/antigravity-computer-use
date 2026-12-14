import {
  dispatchBackgroundPointClickDetailed,
  dispatchBackgroundPointDragDetailed,
  extractResultImage,
  extractResultText,
  unhideAppWithoutActivating,
} from "./background-policy.mjs";
import { recordDispatchAttemptWithCoverage } from "./action-metrics.mjs";
import {
  buildActionReceipt,
  extractReusableQueryTerm,
  formatShortReceiptFooter,
  normalizeToReceiptV1,
  toLegacyDeliveryReceipt,
  toLegacyDeliveryStatus,
} from "./action-receipt.mjs";
import {
  evaluateWindowObservationCompleteness,
  buildRouteScopeFromMeta,
  evaluateScreenshotMetaProof,
  hasMatchingAspectRatio,
  isSingleWindowProven,
  normalizeElementBounds,
  resolveFocusedWindowObservation,
} from "./app-snapshot-registry.mjs";
import { isWriteOutcomeUnknown, validateInvokeMenuArgs } from "./ax-bridge.mjs";
import { formatDeliveryRoute } from "./focus-policy-guard.mjs";
import {
  isValidOutboundDeliveryMode,
  normalizeIngressDeliveryMode,
} from "./focus-policy-guard.mjs";
import {
  createSecurityPromptError,
  hasActiveSecurityPromptChannel,
} from "./security-prompt-guard.mjs";
import { isTakeoverAbortedError, TakeoverAbortedError } from "./takeover-controller.mjs";
import {
  buildStaleRefToolResult,
  computeFrameDigest,
  isTerminalBundleId,
  resolveJxaPostTrust,
  shouldAttemptSelectedTextFastPath,
  tryHeadlessBackgroundScroll,
  tryHeadlessContextMenu,
  tryHeadlessSelectedTextInsert,
  tryWindowKey,
  tryWindowPostClick,
  tryWindowScroll,
  tryWindowText,
  verifyEditableTextFocus,
  verifySetValueObservation,
} from "./headless-engine.mjs";

function nowMonotonicMs() {
  return typeof performance?.now === "function" ? performance.now() : Date.now();
}

export function attachDeliveryReceipt(result, receipt) {
  if (!result || typeof result !== "object" || !receipt || typeof receipt !== "object") {
    return result;
  }
  const v1 = normalizeToReceiptV1(receipt);
  const legacy = toLegacyDeliveryReceipt(v1);
  result.structuredContent = v1;
  Object.defineProperty(result, "_deliveryReceipt", {
    value: legacy,
    enumerable: false,
    configurable: true,
    writable: true,
  });
  return result;
}

export const STALE_SNAPSHOT_RE =
  /requires a current.*target window|no longer exists|stale window|No window bounds|coordinate input requires a delivered screenshot|Screenshot omitted|No app state|Run get_app_state|previous element indexes invalidated|Read AX before element-targeted actions/iu;

export function appendResultFooter(result, footerText) {
  if (!result || !footerText || !Array.isArray(result.content)) return result;
  const content = result.content.map((item) => ({ ...item }));
  const firstTextIdx = content.findIndex(
    (item) => item?.type === "text" && typeof item.text === "string"
  );
  if (firstTextIdx >= 0) {
    if (!content[firstTextIdx].text.includes(footerText)) {
      content[firstTextIdx].text = content[firstTextIdx].text
        ? `${content[firstTextIdx].text}\n${footerText}`
        : footerText;
    }
  } else {
    content.unshift({ type: "text", text: footerText });
  }
  return { ...result, content };
}

function isValidTinyOverrideGeometry(ov) {
  return Boolean(
    ov &&
      ov.bounds &&
      Number.isFinite(ov.imgWidth) &&
      ov.imgWidth > 0 &&
      Number.isFinite(ov.imgHeight) &&
      ov.imgHeight > 0 &&
      Number.isFinite(ov.bounds.x) &&
      Number.isFinite(ov.bounds.y) &&
      Number.isFinite(ov.bounds.width) &&
      ov.bounds.width > 0 &&
      Number.isFinite(ov.bounds.height) &&
      ov.bounds.height > 0
  );
}

function isWithinTinyOverrideBounds(ov, x, y) {
  return x >= 0 && y >= 0 && x <= ov.imgWidth + 1 && y <= ov.imgHeight + 1;
}

function mapTinyOverridePoint(ov, x, y) {
  return {
    screenX: ov.bounds.x + (x / ov.imgWidth) * ov.bounds.width,
    screenY: ov.bounds.y + (y / ov.imgHeight) * ov.bounds.height,
  };
}

/**
 * Single authoritative pure coordinate seam: convert window-local logical points
 * (e.g., OCU `query` `bounds` or `AXPosition - winOrigin`) into encoded screenshot
 * pixels for `click({ x, y })`, absorbing Retina scaling & `MAX_DIMENSION=1280`.
 */
export function windowPointToScreenshotPixel(
  point,
  { windowWidth, windowHeight, imageWidth, imageHeight } = {}
) {
  const px = Number(point?.x);
  const py = Number(point?.y);
  const ww = Number(windowWidth);
  const wh = Number(windowHeight);
  const iw = Number(imageWidth);
  const ih = Number(imageHeight);
  if (
    !Number.isFinite(px) ||
    !Number.isFinite(py) ||
    !(ww > 0) ||
    !(wh > 0) ||
    !(iw > 0) ||
    !(ih > 0)
  ) {
    return null;
  }
  return {
    x: (px * iw) / ww,
    y: (py * ih) / wh,
  };
}

const AX_ORIGIN_OFFSET_BUNDLE_RE = /^com\.lemon\.lvpro$/iu;

const AX_SELECTED_TEXT_TERMINAL_REFUSAL_REASONS = new Set([
  "secure_field",
  "target_not_running",
  "process_changed",
  "bundle_id_mismatch",
  "target_pid_mismatch",
  "focused_window_mismatch",
  "focused_window_unproven",
  "ax_illegal_argument",
  "ax_invalid_ui_element",
  "ax_api_disabled",
]);

function hasAxOriginOffsetQuirk(bundle, match) {
  return (
    AX_ORIGIN_OFFSET_BUNDLE_RE.test(String(bundle || "").trim()) &&
    Boolean(normalizeElementBounds(match?.bounds || match?.frame))
  );
}

function normalizeUnknownOutcomeResult(
  res,
  fallbackText = "Write outcome unknown; blocked fallback or retry to avoid duplicate side effects.",
  fallbackReason = "write_outcome_unknown"
) {
  const existingText = extractResultText(res);
  return {
    ...(res && typeof res === "object" ? res : {}),
    isError: true,
    deliveryState: "sent_unknown",
    fatal: true,
    code: "WRITE_OUTCOME_UNKNOWN",
    reason: res?.reason || fallbackReason,
    content:
      Array.isArray(res?.content) && res.content.length > 0
        ? res.content
        : [{ type: "text", text: existingText || fallbackText }],
  };
}

function sentUnknownError(message, reason = "write_outcome_unknown") {
  return {
    isError: true,
    deliveryState: "sent_unknown",
    fatal: true,
    code: "WRITE_OUTCOME_UNKNOWN",
    reason,
    content: [{ type: "text", text: message }],
  };
}

/**
 * Authorize converting Window-Local Points onto the current OCU action screenshot
 * under the Same-Window Proof invariant.
 */
function parseStrictFiniteCoord(val) {
  if (val === null || val === undefined || val === "" || typeof val === "boolean") {
    return NaN;
  }
  if (typeof val === "string" && !/^[+-]?\d+(?:\.\d+)?$/u.test(val.trim())) {
    return NaN;
  }
  const n = Number(val);
  return Number.isFinite(n) ? n : NaN;
}

export function authorizeActionScreenshotCoords(
  meta,
  {
    pid = null,
    callerExplicitWindowId = null,
    targetWindowId = null,
    windowSize = null,
    localPoint = null,
    actionPeerInstanceId = null,
    liveWindowObs = null,
  } = {}
) {
  const proof = evaluateScreenshotMetaProof(meta, {
    pid,
    expectedPeerInstanceId: actionPeerInstanceId,
    callerExplicitWindowId,
    targetWindowId,
    windowSize,
    liveWindowObs,
    requireSingleWindow: false,
    requirePositiveWid: true,
  });
  const lx = parseStrictFiniteCoord(localPoint?.x);
  const ly = parseStrictFiniteCoord(localPoint?.y);
  const ww = parseStrictFiniteCoord(windowSize?.width);
  const wh = parseStrictFiniteCoord(windowSize?.height);
  const hasValidInput = Boolean(
    localPoint &&
      Number.isFinite(lx) &&
      Number.isFinite(ly) &&
      windowSize &&
      ww > 0 &&
      wh > 0
  );
  const sameWindowProven = Boolean(proof.sameWindowProven && hasValidInput);
  const rawPx = sameWindowProven
    ? windowPointToScreenshotPixel({ x: lx, y: ly }, {
        windowWidth: ww,
        windowHeight: wh,
        imageWidth: proof.width,
        imageHeight: proof.height,
      })
    : null;
  const rx = rawPx ? Math.round(rawPx.x) : null;
  const ry = rawPx ? Math.round(rawPx.y) : null;
  const authorized = Boolean(
    sameWindowProven && rawPx && rx >= 0 && ry >= 0 && rx <= proof.width && ry <= proof.height
  );

  return {
    authorized,
    sameWindowProven,
    pixelPoint: authorized ? { x: rx, y: ry } : null,
    peerInstanceId: proof.peerInstanceId,
    singleWindowProven: proof.singleWindowProven,
    windowCount: proof.windowCount,
  };
}

/**
 * Inverse seam: convert encoded screenshot pixels back into window-local logical points
 * (`pointWindowPt`) for `window_post` / `window_scroll`.
 */
export function screenshotPixelToWindowPoint(
  pixel,
  { windowWidth, windowHeight, imageWidth, imageHeight } = {}
) {
  const sx = Number(pixel?.x);
  const sy = Number(pixel?.y);
  const ww = Number(windowWidth);
  const wh = Number(windowHeight);
  const iw = Number(imageWidth);
  const ih = Number(imageHeight);
  if (
    !Number.isFinite(sx) ||
    !Number.isFinite(sy) ||
    !(ww > 0) ||
    !(wh > 0) ||
    !(iw > 0) ||
    !(ih > 0)
  ) {
    return null;
  }
  return {
    x: (sx * ww) / iw,
    y: (sy * wh) / ih,
  };
}

function unpackPointDispatchResult(rawRes, defaultMethod, actionLabel) {
  const isObj = typeof rawRes === "object" && rawRes !== null;
  const ok = isObj ? Boolean(rawRes.delivered) : Boolean(rawRes);
  const deliveryState = isObj ? rawRes.deliveryState : undefined;
  const reason = isObj ? rawRes.reason : undefined;
  const method = (isObj && rawRes.method) || defaultMethod;
  const unknown = isObj && isWriteOutcomeUnknown(rawRes);
  const baseErr = {
    isError: true,
    ...(deliveryState ? { deliveryState } : {}),
    ...(reason ? { reason } : {}),
    content: [
      {
        type: "text",
        text:
          reason === "jxa_accessibility_untrusted"
            ? `Background point ${actionLabel} unavailable (jxa_accessibility_untrusted).`
            : reason
              ? `Background point ${actionLabel} failed (${reason}).`
              : `Background point ${actionLabel} failed.`,
      },
    ],
  };
  const result = ok
    ? {
        isError: false,
        content: [{ type: "text", text: actionLabel === "drag" ? "Drag delivered via app_post" : "ok" }],
      }
    : unknown
      ? normalizeUnknownOutcomeResult(baseErr)
      : baseErr;
  return { method, result };
}

/**
 * Compute center point of `targetBox`, clipped inside `clipBox` (e.g., visible list viewport)
 * when provided and intersecting; falls back to `targetBox` center if no overlap.
 */
export function clipBoxIntersectionCenter(targetBox, clipBox = null, { requireOverlap = false } = {}) {
  if (!targetBox || !(Number(targetBox.w) > 0) || !(Number(targetBox.h) > 0)) return null;
  const tx1 = Number(targetBox.x);
  const ty1 = Number(targetBox.y);
  const tx2 = tx1 + Number(targetBox.w);
  const ty2 = ty1 + Number(targetBox.h);
  if (clipBox && Number(clipBox.w) > 0 && Number(clipBox.h) > 0) {
    const cx1 = Number(clipBox.x);
    const cy1 = Number(clipBox.y);
    const cx2 = cx1 + Number(clipBox.w);
    const cy2 = cy1 + Number(clipBox.h);
    const ix1 = Math.max(tx1, cx1);
    const iy1 = Math.max(ty1, cy1);
    const ix2 = Math.min(tx2, cx2);
    const iy2 = Math.min(ty2, cy2);
    if (ix2 > ix1 && iy2 > iy1) {
      return { x: (ix1 + ix2) / 2, y: (iy1 + iy2) / 2 };
    }
    if (requireOverlap) {
      return null;
    }
  }
  return { x: (tx1 + tx2) / 2, y: (ty1 + ty2) / 2 };
}

function buildActNativeClickArgs({
  app,
  clickMethod,
  match,
  resolvedTarget = null,
  meta = null,
  auth = null,
  callerExplicitWindowId = null,
  queryPeerInstanceId = null,
  jxaTrusted = true,
  mouseButton = "left",
  clickCount = 1,
}) {
  const isPinned = Number(callerExplicitWindowId) > 0;
  const sameWindowProven = Boolean(auth?.sameWindowProven);
  const canMapPx = Boolean(auth?.authorized && auth?.pixelPoint);
  const rx = auth?.pixelPoint?.x ?? null;
  const ry = auth?.pixelPoint?.y ?? null;

  // OCU app_post sends PID-only events without window routing; refuse without proven single-window target match.
  if (clickMethod === "app_post") {
    if (!sameWindowProven || !isSingleWindowProven(auth)) {
      return null;
    }
  }

  const matchWid = Number(match?.window_id || 0);
  const elemMeta = match?.index !== undefined ? meta?.elements?.get(String(match.index)) : null;
  const hasPinnedMatchWid =
    matchWid === Number(callerExplicitWindowId) ||
    Number(elemMeta?.windowId || 0) === Number(callerExplicitWindowId);
  const hasSnapshotProvenance = Boolean(elemMeta && elemMeta.origin);
  const canUseIdx =
    match?.index !== undefined && (!isPinned || (hasPinnedMatchWid && hasSnapshotProvenance));

  if (clickMethod === "sky_click" && isPinned && !sameWindowProven && !canUseIdx) {
    return null;
  }

  const bundle = String(meta?.bundleId || app || "").trim();
  const preferPx =
    canMapPx &&
    (resolvedTarget?.reason === "ax_card" ||
      resolvedTarget?.axOriginMismatch === true ||
      (!jxaTrusted && hasAxOriginOffsetQuirk(bundle, match)));

  if ((preferPx || !canUseIdx) && canMapPx) {
    return {
      clickArgs: {
        app,
        click_method: clickMethod,
        x: rx,
        y: ry,
        mouse_button: mouseButton,
        click_count: clickCount,
      },
      expectedAgentInstanceId: auth?.peerInstanceId || null,
    };
  }
  if (canUseIdx) {
    return {
      clickArgs: {
        app,
        click_method: clickMethod,
        element_index: String(match.index),
        mouse_button: mouseButton,
        click_count: clickCount,
      },
      expectedAgentInstanceId: queryPeerInstanceId || null,
    };
  }
  return null;
}

/**
 * Deduplicate nested parent/child `query` matches on the same UI control/card
 * while keeping independently actionable overlapping controls distinct (preventing
 * false AMBIGUOUS_TARGET without silently swallowing separate interactive buttons).
 */
export function dedupeSpatiallyOverlappingMatches(matches = []) {
  if (!Array.isArray(matches) || matches.length <= 1) return Array.isArray(matches) ? matches : [];
  const normBox = (m) => {
    const b = normalizeElementBounds(m?.bounds || m?.frame);
    return b ? { ...b, area: b.w * b.h } : null;
  };
  const overlapRatio = (a, b) => {
    const ix1 = Math.max(a.x, b.x);
    const iy1 = Math.max(a.y, b.y);
    const ix2 = Math.min(a.x + a.w, b.x + b.w);
    const iy2 = Math.min(a.y + a.h, b.y + b.h);
    if (ix2 <= ix1 || iy2 <= iy1) return 0;
    const inter = (ix2 - ix1) * (iy2 - iy1);
    const minArea = Math.min(a.area, b.area);
    return minArea > 0 ? inter / minArea : 0;
  };
  const clickableBonus = (m) => {
    const r = String(m?.role || "").toLowerCase();
    return /button|cell|menuitem|tab|checkbox|radio|link/.test(r) ? 1 : 0;
  };
  const primaryLabel = (m) =>
    String(m?.title || m?.label || m?.text || m?.description || m?.value || m?.identifier || "")
      .trim()
      .toLowerCase();
  const representsSameControl = (a, b) => {
    // Only collapse two clickable controls when they share an identifier or identical label (or one lacks own identity)
    if (a.clickRank > 0 && b.clickRank > 0) {
      const idA = String(a.match?.identifier || "").trim();
      const idB = String(b.match?.identifier || "").trim();
      if (idA && idB) return idA === idB;
      const lblA = primaryLabel(a.match);
      const lblB = primaryLabel(b.match);
      if (lblA && lblB) return lblA === lblB;
    }
    return true;
  };

  // Strict weak ordering: smaller area first, then clickable rank, then original order
  const decorated = matches.map((m, origIdx) => ({
    match: m,
    origIdx,
    winId: Number(m?.window_id) > 0 ? Number(m.window_id) : 0,
    box: normBox(m),
    clickRank: clickableBonus(m),
  }));
  decorated.sort((a, b) => {
    if (a.box && !b.box) return -1;
    if (!a.box && b.box) return 1;
    if (a.box && b.box && a.box.area !== b.box.area) return a.box.area - b.box.area;
    if (a.clickRank !== b.clickRank) return b.clickRank - a.clickRank;
    return a.origIdx - b.origIdx;
  });

  const kept = [];
  for (const item of decorated) {
    if (!item.box) {
      kept.push(item);
      continue;
    }
    const existingIdx = kept.findIndex(
      (k) =>
        k.box &&
        !(item.winId > 0 && k.winId > 0 && item.winId !== k.winId) &&
        overlapRatio(item.box, k.box) >= 0.7 &&
        representsSameControl(item, k)
    );
    if (existingIdx < 0) {
      kept.push(item);
    } else if (item.clickRank > kept[existingIdx].clickRank) {
      // Promote wrapping clickable container (e.g. AXButton card) over plain text descendant
      kept[existingIdx] = item;
    }
  }
  return kept.map((k) => k.match);
}

/**
 * Deep Module: BackgroundActionExecutor
 *
 * Encapsulates Delivery Route selection and dispatch (Window-Local Delivery Floor,
 * SkyLight / CGEvent cascade, Tiny Window Override coordinate remapping,
 * AXShowMenu / AXScrollBar / AXSelectedText direct routes, and set_value sky_bypass
 * with editable-focus safety gate) plus closed-loop post-action readback verification.
 */
export class BackgroundActionExecutor {
  constructor({
    actionPeer,
    axBridge = null,
    desktopHelperClient = null,
    focusPolicyGuard,
    registry,
    unhideAppFn = unhideAppWithoutActivating,
    refreshActionStateFn = null,
    pointClickFn = dispatchBackgroundPointClickDetailed,
    pointDragFn = dispatchBackgroundPointDragDetailed,
    editableFocusFn = verifyEditableTextFocus,
    selectedTextInsertFn = tryHeadlessSelectedTextInsert,
    axScrollFallbackFn = tryHeadlessBackgroundScroll,
    contextMenuFallbackFn = tryHeadlessContextMenu,
    windowClickFn = tryWindowPostClick,
    windowKeyFn = tryWindowKey,
    windowTextFn = tryWindowText,
    windowScrollFn = tryWindowScroll,
    takeoverController = null,
    securityPromptGuard = null,
    explicitSecurityPromptGuard = undefined,
    actionMetrics = null,
    hasLiveStreamForTarget = null,
    postActionDelayMs = 55,
    windowTransitionRetryDelayMs = 220,
  } = {}) {
    this.actionPeer = actionPeer;
    this.axBridge = axBridge;
    this.desktopHelperClient = desktopHelperClient;
    this.focusPolicyGuard = focusPolicyGuard;
    this.registry = registry;
    this.unhideAppFn = unhideAppFn;
    this.refreshActionStateFn = refreshActionStateFn;
    this.pointClickFn = pointClickFn;
    this.pointDragFn = pointDragFn;
    this.editableFocusFn = editableFocusFn;
    this.selectedTextInsertFn = selectedTextInsertFn;
    this.axScrollFallbackFn = axScrollFallbackFn;
    this.contextMenuFallbackFn = contextMenuFallbackFn;
    this.windowClickFn = windowClickFn;
    this.windowKeyFn = windowKeyFn;
    this.windowTextFn = windowTextFn;
    this.windowScrollFn = windowScrollFn;
    this.takeoverController = takeoverController;
    this.securityPromptGuard = securityPromptGuard;
    this.explicitSecurityPromptGuard =
      typeof explicitSecurityPromptGuard === "boolean"
        ? explicitSecurityPromptGuard
        : Boolean(securityPromptGuard);
    this.actionMetrics = actionMetrics;
    this.hasLiveStreamForTarget = hasLiveStreamForTarget;
    this.postActionDelayMs = postActionDelayMs;
    this.windowTransitionRetryDelayMs = windowTransitionRetryDelayMs;
  }

  #beforeWrite(operation, isRead = false) {
    this.takeoverController?.assertMayDispatch(operation, { isRead });
    if (!isRead) operation?.assertCurrentFrame?.();
  }

  #resolveRouteScope(meta, opts = {}) {
    if (typeof this.registry?.buildRouteScope === "function") {
      return this.registry.buildRouteScope(meta, opts);
    }
    return buildRouteScopeFromMeta(meta, opts);
  }

  async #resolveBundleIdForTerminalCheck(preMeta) {
    if (typeof preMeta?.bundleId === "string" && preMeta.bundleId.trim()) {
      return preMeta.bundleId.trim();
    }
    if (
      preMeta?.pid > 0 &&
      this.axBridge?.enabled !== false &&
      typeof this.axBridge?.getProcessInfo === "function"
    ) {
      const info = await this.axBridge.getProcessInfo(preMeta.pid).catch(() => null);
      if (typeof info?.bundleId === "string" && info.bundleId.trim()) {
        return info.bundleId.trim();
      }
    }
    return null;
  }

  #trackWrite(operation, promise, routeKey = null) {
    if (!this.takeoverController) return promise;
    return this.takeoverController.trackNativeWrite(operation, promise, { routeKey });
  }

  #runTrackedActWrite(operation, routeKey, dispatchFn) {
    let promise;
    try {
      promise = Promise.resolve(dispatchFn());
    } catch (err) {
      promise = Promise.reject(err);
    }
    return this.#trackWrite(operation, promise, routeKey);
  }

  #rethrowIfAborted(err) {
    if (err?.aborted) throw err;
    if (err?.deliveryState === "sent_unknown" || err?.code === "WRITE_OUTCOME_UNKNOWN") {
      throw new TakeoverAbortedError(
        err?.message || "窗口操作写入结果未知，已阻断后续回退点击以防重复触发。",
        {
          code: "WRITE_OUTCOME_UNKNOWN",
          deliveryState: "sent_unknown",
        }
      );
    }
  }

  #buildReservedHotkeyErrorIfBlocked(toolName, key, operation) {
    if (
      toolName === "press_key" &&
      operation?.isAi &&
      this.takeoverController?.isReservedHotkey(key)
    ) {
      return {
        isError: true,
        fatal: true,
        content: [
          {
            type: "text",
            text: `[RESERVED_HOTKEY] 禁止 AI 发送人类急停热键 "${key}"。`,
          },
        ],
      };
    }
    return null;
  }

  #formatSecurityPromptError(errOrRes) {
    const code =
      errOrRes?.code === "SECURITY_PROMPT_PROTECTED"
        ? "SECURITY_PROMPT_PROTECTED"
        : "SECURITY_PROMPT_UNVERIFIED";
    const deliveryState =
      errOrRes?.deliveryState === "sent_unknown" ? "sent_unknown" : "not_sent";
    const message =
      errOrRes?.message ||
      (code === "SECURITY_PROMPT_PROTECTED"
        ? `Action refused by security prompt protection (${errOrRes?.reason || "protected"}).`
        : `Security prompt state could not be verified (${errOrRes?.reason || "unverified"}).`);
    return {
      isError: true,
      deliveryState,
      fatal: true,
      code,
      reason: errOrRes?.reason || errOrRes?.securityPrompt?.reason || code,
      ...(errOrRes?.securityPrompt ? { securityPrompt: errOrRes.securityPrompt } : {}),
      content: [{ type: "text", text: message }],
    };
  }

  #isSecurityPromptFailure(errOrRes) {
    return (
      errOrRes?.code === "SECURITY_PROMPT_PROTECTED" ||
      errOrRes?.code === "SECURITY_PROMPT_UNVERIFIED" ||
      errOrRes?.reason === "SECURITY_PROMPT_PROTECTED" ||
      errOrRes?.reason === "SECURITY_PROMPT_UNVERIFIED"
    );
  }

  #hasActiveSecurityPromptChannel() {
    return hasActiveSecurityPromptChannel({
      explicitSecurityPromptGuard: this.explicitSecurityPromptGuard,
      desktopHelperClient: this.desktopHelperClient,
      axBridge: this.axBridge,
    });
  }

  async #prepareLocalSecurityBeforeWrite(target, operation) {
    if (!this.securityPromptGuard || !this.#hasActiveSecurityPromptChannel()) {
      return { ok: true, beforeWriteCheck: () => this.#beforeWrite(operation, false) };
    }
    const pauseEpoch = this.takeoverController?.pauseEpoch ?? null;
    try {
      const permit = await this.securityPromptGuard.prepareDispatchPermit(target, { pauseEpoch });
      return {
        ok: true,
        beforeWriteCheck: () => {
          this.#beforeWrite(operation, false);
          this.securityPromptGuard.assertPermitValidSync(permit, { pauseEpoch });
        },
      };
    } catch (err) {
      if (this.#isSecurityPromptFailure(err)) {
        this.actionMetrics?.recordPromptRefusal();
        const formatted = this.#formatSecurityPromptError(err);
        formatted._promptRefusalRecorded = true;
        return { ok: false, errorResult: formatted };
      }
      throw err;
    }
  }

  #buildPeerPromptGateOptions(toolName, callArgs, options = {}, baseBeforeWrite = null) {
    const isMutating =
      toolName !== "list_apps" &&
      toolName !== "get_app_state" &&
      toolName !== "query" &&
      toolName !== "find_text" &&
      toolName !== "get_frontmost_app";
    if (!this.securityPromptGuard || !isMutating || !this.#hasActiveSecurityPromptChannel()) {
      return {
        prepareDispatch: null,
        beforeWriteCheck: baseBeforeWrite,
      };
    }
    const pixelPoint = (x, y) => {
      const px = parseStrictFiniteCoord(x);
      const py = parseStrictFiniteCoord(y);
      return Number.isFinite(px) && Number.isFinite(py) ? { x: px, y: py } : null;
    };
    const pointPx = pixelPoint(callArgs?.x, callArgs?.y);
    const dragStartPx = pixelPoint(callArgs?.from_x, callArgs?.from_y);
    const dragEndPx = pixelPoint(callArgs?.to_x, callArgs?.to_y);
    const shot = options?.preMeta?.actionScreenshotMeta;
    const bounds = normalizeElementBounds(shot?.windowBounds);
    const proof = (pointPx || dragStartPx || dragEndPx) && evaluateScreenshotMetaProof(options?.preMeta, {
      expectedPeerInstanceId: this.actionPeer?.agentInstanceId || null,
      targetWindowId: options?.requiredWindowId || options?.preMeta?.windowId || null,
    });
    const screenPoint = (point) => {
      if (!point || !bounds || !proof?.proven || point.x < 0 || point.y < 0 || point.x > proof.width || point.y > proof.height) return null;
      const local = screenshotPixelToWindowPoint(point, { windowWidth: bounds.w, windowHeight: bounds.h, imageWidth: proof.width, imageHeight: proof.height });
      return local ? { x: bounds.x + local.x, y: bounds.y + local.y } : null;
    };
    const pointPt = screenPoint(pointPx);
    const dragStartPt = screenPoint(dragStartPx);
    const dragEndPt = screenPoint(dragEndPx);
    const target = {
      routeKind: toolName,
      pid: options?.targetPid ?? options?.preMeta?.pid ?? null,
      windowId:
        options?.requiredWindowId ??
        options?.windowDelivery?.windowId ??
        options?.preMeta?.windowId ??
        null,
      pointPt,
      dragStartPt,
      dragEndPt,
      requiresForegroundFocus:
        toolName === "press_key" ||
        toolName === "type_text" ||
        toolName === "hotkey" ||
        toolName === "key_down" ||
        toolName === "key_up" ||
        callArgs?.click_method === "sky_click",
    };
    let currentPermit = null;
    const pauseEpoch = this.takeoverController?.pauseEpoch ?? null;
    return {
      prepareDispatch: async () => {
        if ((pointPx && !pointPt) || (dragStartPx && !dragStartPt) || (dragEndPx && !dragEndPt)) {
          throw createSecurityPromptError("SECURITY_PROMPT_UNVERIFIED", "Coordinate geometry could not be verified.", { reason: "unproven_screen_geometry" });
        }
        currentPermit = await this.securityPromptGuard.prepareDispatchPermit(target, { pauseEpoch });
      },
      beforeWriteCheck: () => {
        baseBeforeWrite?.();
        if (currentPermit) {
          this.securityPromptGuard.assertPermitValidSync(currentPermit, { pauseEpoch });
        }
      },
    };
  }

  #formatWindowClickOutcome(winRes, { fallbackText, mapReasonText = false } = {}) {
    if (winRes?.delivered) {
      return {
        isError: false,
        ...(winRes?.deliveryScope ? { deliveryScope: winRes.deliveryScope } : {}),
        content: [{ type: "text", text: "ok" }],
      };
    }
    if (this.#isSecurityPromptFailure(winRes)) {
      if (winRes?.deliveryState === "sent_unknown") {
        return normalizeUnknownOutcomeResult(winRes, fallbackText);
      }
      return this.#formatSecurityPromptError(winRes);
    }
    const text =
      mapReasonText && winRes?.reason === "out_of_bounds"
        ? "Click coordinates are outside the current window screenshot bounds."
        : mapReasonText && winRes?.reason === "window_resized"
          ? "Target window size changed since screenshot; run get_app_state before retrying."
          : fallbackText;
    if (isWriteOutcomeUnknown(winRes)) {
      return normalizeUnknownOutcomeResult(winRes, text);
    }
    return {
      isError: true,
      ...(winRes?.deliveryState ? { deliveryState: winRes.deliveryState } : {}),
      ...(winRes?.reason ? { reason: winRes.reason } : {}),
      ...(winRes?.code ? { code: winRes.code } : {}),
      ...(winRes?.fatal || mapReasonText
        ? {
            fatal:
              Boolean(winRes?.fatal) ||
              winRes?.reason === "out_of_bounds" ||
              winRes?.reason === "window_resized" ||
              winRes?.reason === "element_window_mismatch" ||
              winRes?.reason === "WINDOW_ROUTE_UNPROVEN",
          }
        : {}),
      content: [{ type: "text", text }],
    };
  }

  #buildJxaUntrustedError(text, { fatal = false } = {}) {
    return {
      isError: true,
      deliveryState: "not_sent",
      reason: "jxa_accessibility_untrusted",
      ...(fatal ? { fatal: true } : {}),
      content: [{ type: "text", text }],
    };
  }

  #authorizeCoordDispatch(
    preMeta,
    {
      liveWindowObs = null,
      targetWindowId = null,
      windowSize = null,
      requireSingleWindow = false,
      points = [],
      actionLabel = "click",
    } = {}
  ) {
    const proof = evaluateScreenshotMetaProof(preMeta, {
      expectedPeerInstanceId: this.actionPeer?.agentInstanceId || null,
      targetWindowId,
      windowSize,
      liveWindowObs,
      requireSingleWindow,
      requirePositiveWid: true,
    });
    if (!proof.sameWindowProven) {
      return {
        ok: false,
        reason: "unproven_same_window",
        message: `Coordinate ${actionLabel} blocked (unproven_same_window): Same-Window Proof is missing or stale for the current screenshot; run get_app_state or target a window-verified element before acting.`,
      };
    }
    if (requireSingleWindow && !proof.singleWindowProven) {
      return {
        ok: false,
        reason: "unproven_single_window",
        message: `Coordinate ${actionLabel} blocked (unproven_single_window): PID-level fallback requires a proven single-window screenshot match.`,
      };
    }
    for (const pt of Array.isArray(points) ? points : []) {
      const px = Array.isArray(pt) ? pt[0] : pt?.x;
      const py = Array.isArray(pt) ? pt[1] : pt?.y;
      if (
        !Number.isFinite(px) ||
        !Number.isFinite(py) ||
        px < 0 ||
        py < 0 ||
        px > proof.width ||
        py > proof.height
      ) {
        return {
          ok: false,
          reason: "out_of_bounds",
          message: `Coordinate ${actionLabel} out of bounds: (${px}, ${py}) lies outside current window screenshot bounds (${proof.width}x${proof.height}).`,
        };
      }
    }
    return { ok: true, proof };
  }

  async #callActionPeerWithRecovery(
    toolName,
    callArgs,
    app,
    {
      shouldFollow = true,
      allowAutoRefresh = true,
      operation = null,
      timeoutMs = undefined,
      expectedAgentInstanceId = null,
      preMeta = null,
      preElement = null,
      requiredWindowId = null,
      windowDelivery = null,
    } = {}
  ) {
    if (
      !isValidOutboundDeliveryMode(callArgs?.click_method, { kind: "click" }) ||
      !isValidOutboundDeliveryMode(callArgs?.key_method, { kind: "key" })
    ) {
      return {
        isError: true,
        deliveryState: "not_sent",
        fatal: true,
        code: "UNSUPPORTED_DELIVERY_MODE",
        reason: "unsupported_delivery_mode",
        content: [
          {
            type: "text",
            text: `Unsupported outbound delivery mode: ${String(callArgs?.click_method ?? callArgs?.key_method)}`,
          },
        ],
      };
    }
    const routeTag =
      toolName === "click" || toolName === "drag"
        ? `${toolName}:${callArgs?.click_method || "native"}`
        : toolName === "press_key" || toolName === "type_text"
          ? `${toolName}:${callArgs?.key_method || "native"}`
          : toolName;
    const baseBeforeWriteCheck = () => this.#beforeWrite(operation, false);
    const gateHooks = this.#buildPeerPromptGateOptions(
      toolName,
      callArgs,
      { preMeta, requiredWindowId, windowDelivery },
      baseBeforeWriteCheck
    );
    const invokePeer = async () => {
      try {
        return await this.#trackWrite(
          operation,
          this.actionPeer.callTool(toolName, callArgs, timeoutMs, {
            prepareDispatch: gateHooks.prepareDispatch,
            beforeWriteCheck: gateHooks.beforeWriteCheck,
            expectedAgentInstanceId,
          }),
          routeTag
        );
      } catch (err) {
        if (this.#isSecurityPromptFailure(err)) {
          return this.#formatSecurityPromptError(err);
        }
        if (err?.code === "STALE_PEER_GENERATION") {
          return {
            isError: true,
            deliveryState: "not_sent",
            fatal: true,
            reason: "stale_peer_generation",
            content: [{ type: "text", text: err.message }],
          };
        }
        throw err;
      }
    };

    baseBeforeWriteCheck();
    let lastRes = await invokePeer();
    if (isWriteOutcomeUnknown(lastRes)) return normalizeUnknownOutcomeResult(lastRes);
    if (!lastRes?.isError || lastRes?.fatal || lastRes?.reason === "stale_peer_generation") return lastRes;

    const hasFiniteCoord = (v) => Number.isFinite(parseStrictFiniteCoord(v));
    const isCoordPeerOp =
      (toolName === "click" || toolName === "drag" || toolName === "scroll") &&
      (hasFiniteCoord(callArgs?.x) ||
        hasFiniteCoord(callArgs?.y) ||
        hasFiniteCoord(callArgs?.from_x) ||
        hasFiniteCoord(callArgs?.from_y) ||
        hasFiniteCoord(callArgs?.to_x) ||
        hasFiniteCoord(callArgs?.to_y));

    const errText = extractResultText(lastRes);
    if (!isCoordPeerOp && /target app is hidden/iu.test(errText)) {
      baseBeforeWriteCheck();
      const meta = this.registry.getMeta(app);
      await this.#trackWrite(operation, this.unhideAppFn(meta?.pid, app), `${toolName}:unhide`);
      baseBeforeWriteCheck();
      lastRes = await invokePeer();
      if (isWriteOutcomeUnknown(lastRes)) return normalizeUnknownOutcomeResult(lastRes);
      if (!lastRes?.isError || lastRes?.fatal || lastRes?.reason === "stale_peer_generation") return lastRes;
    }

    if (
      !isCoordPeerOp &&
      allowAutoRefresh &&
      typeof this.refreshActionStateFn === "function" &&
      STALE_SNAPSHOT_RE.test(extractResultText(lastRes))
    ) {
      const elemIdxRaw =
        callArgs?.element_index !== undefined && callArgs?.element_index !== null
          ? String(callArgs.element_index).trim()
          : "";
      if (elemIdxRaw && elemIdxRaw !== "0" && Number(elemIdxRaw) >= 1_000_000) {
        const latestNow = this.registry.getLatestSnapshot(preMeta?.bundleId || app);
        return {
          ...buildStaleRefToolResult({
            errorCode: "STALE_REF",
            message: `Query element alias #${elemIdxRaw} is no longer valid in native AX table; re-run query or get_app_state before retrying.`,
            currentSnapshotId: latestNow?.id || null,
          }),
          fatal: true,
          deliveryState: "not_sent",
        };
      }
      this.#beforeWrite(operation, true);
      const refreshRes = await this.refreshActionStateFn(app, { shouldFollow, operation });
      if (refreshRes?.isError) return lastRes;
      const refreshedMeta = this.registry.getMeta(app);
      const windowOrProcDrifted = Boolean(
        preMeta &&
          refreshedMeta &&
          ((preMeta.pid > 0 && refreshedMeta.pid > 0 && preMeta.pid !== refreshedMeta.pid) ||
            (preMeta.processToken &&
              refreshedMeta.processToken &&
              preMeta.processToken !== refreshedMeta.processToken) ||
            (preMeta.windowId > 0 &&
              refreshedMeta.windowId > 0 &&
              preMeta.windowId !== refreshedMeta.windowId) ||
            (preMeta.windowTitle &&
              refreshedMeta.windowTitle &&
              preMeta.windowTitle !== refreshedMeta.windowTitle))
      );
      if (windowOrProcDrifted) {
        return {
          ...buildStaleRefToolResult({
            errorCode: "STALE_REF",
            message:
              "Target window or process changed during state refresh; blocked automatic action replay.",
            currentSnapshotId: refreshedMeta?.snapshotId || null,
          }),
          fatal: true,
          deliveryState: "not_sent",
        };
      }
      if (elemIdxRaw && elemIdxRaw !== "0" && (preElement || preMeta?.actionHasAx)) {
        const refreshedEl = refreshedMeta?.elements?.get(elemIdxRaw) || null;
        if (
          !preElement?.fingerprint ||
          !refreshedEl?.fingerprint ||
          refreshedEl.fingerprint !== preElement.fingerprint
        ) {
          return {
            ...buildStaleRefToolResult({
              errorCode: "STALE_REF",
              message: `Element #${elemIdxRaw} changed or disappeared after state refresh; blocked automatic action replay.`,
              currentSnapshotId: refreshedMeta?.snapshotId || null,
            }),
            fatal: true,
            deliveryState: "not_sent",
          };
        }
      }
      baseBeforeWriteCheck();
      lastRes = await invokePeer();
      if (isWriteOutcomeUnknown(lastRes)) return normalizeUnknownOutcomeResult(lastRes);
    }

    return lastRes;
  }

  async #dispatchClickMethod(method, ctx) {
    const {
      app,
      cleanArgs,
      parsedRef,
      preMeta,
      preSnapshot,
      preElement,
      shouldFollow,
      allowAutoRefresh,
      fallbackDims = { width: 0, height: 0 },
      operation = null,
    } = ctx;

    if (method === "window_post") {
      const jxaTrusted = await ctx.getJxaTrusted();
      if (!jxaTrusted) {
        return this.#buildJxaUntrustedError(
          "Window-local click unavailable (jxa_accessibility_untrusted): grant Accessibility to osascript or use Open Computer Use routes.",
          { fatal: cleanArgs.click_method === "window_post" }
        );
      }
      if (!(preMeta?.pid > 0) || typeof this.windowClickFn !== "function") {
        return {
          isError: true,
          deliveryState: "not_sent",
          content: [{ type: "text", text: "Window-local click bridge unavailable." }],
        };
      }
      const isCoordClick =
        !parsedRef?.hasElementRef &&
        Number.isFinite(cleanArgs.x) &&
        Number.isFinite(cleanArgs.y);
      const hasPreMetaScreenshot =
        preMeta?.actionHasScreenshot !== false &&
        Number(preMeta?.actionFrameWidth) > 0 &&
        Number(preMeta?.actionFrameHeight) > 0;
      const frameWidth = hasPreMetaScreenshot ? preMeta.actionFrameWidth : 0;
      const frameHeight = hasPreMetaScreenshot ? preMeta.actionFrameHeight : 0;
      if (isCoordClick && !(frameWidth > 0 && frameHeight > 0)) {
        const isFatalNoGeometry =
          cleanArgs.click_method === "window_post" ||
          Boolean(preMeta?.windowId > 0) ||
          Boolean(fallbackDims?.width > 0 && fallbackDims?.height > 0);
        return {
          isError: true,
          deliveryState: "not_sent",
          fatal: isFatalNoGeometry,
          content: [
            {
              type: "text",
              text: "Current window has no matching screenshot geometry; run get_app_state before coordinate click.",
            },
          ],
        };
      }
      const rawOv = preMeta?.tinyWindowOverride || null;
      const matchingOverride =
        rawOv &&
        (!preMeta?.windowId ||
          !rawOv.wid ||
          rawOv.wid === preMeta.windowId ||
          preMeta?.actionScreenshotMeta?.source === "tiny_window_override")
          ? rawOv
          : null;
      const wid = ctx.requiredWindowId || matchingOverride?.wid || preSnapshot?.windowId || preMeta?.windowId || null;
      const windowBounds =
        matchingOverride?.bounds ||
        preMeta?.actionScreenshotMeta?.windowBounds ||
        preMeta?.windowBounds ||
        null;
      const localClickGate = await this.#prepareLocalSecurityBeforeWrite(
        {
          routeKind: "click",
          pid: preMeta.pid,
          windowId: wid || null,
          requiresForegroundFocus: false,
        },
        operation
      );
      if (!localClickGate.ok) {
        return localClickGate.errorResult;
      }
      const beforeWriteCheck = localClickGate.beforeWriteCheck;
      beforeWriteCheck();
      const captureBounds = preMeta?.actionScreenshotMeta?.windowBounds || windowBounds;
      const expW = Number(captureBounds?.width ?? captureBounds?.w ?? 0);
      const expH = Number(captureBounds?.height ?? captureBounds?.h ?? 0);
      const expectedWindowSize = expW > 0 && expH > 0 ? { width: expW, height: expH } : null;
      const winRes = await this.#trackWrite(
        operation,
        this.windowClickFn(preMeta.pid, {
          axBridge: this.axBridge,
          snapshotId: preSnapshot?.id || null,
          elementIndex: parsedRef?.hasElementRef ? parsedRef.rawIndex : null,
          elementMeta: preElement || null,
          x: cleanArgs.x ?? null,
          y: cleanArgs.y ?? null,
          frameWidth,
          frameHeight,
          expectedWindowSize,
          windowTitle: preMeta?.windowTitle || "",
          wid,
          requiredWindowId: Number(ctx.requiredWindowId || 0) > 0 ? Number(ctx.requiredWindowId) : null,
          expectedProcessToken: ctx.windowDelivery?.processToken || preMeta?.processToken || null,
          windowBounds,
          button: cleanArgs.mouse_button || "left",
          clickCount: cleanArgs.click_count ?? 1,
          syntheticTag: this.takeoverController?.syntheticEventTag || 0,
          beforeWriteCheck,
        }),
        "click:window_post"
      ).catch((err) => {
        this.#rethrowIfAborted(err);
        if (this.#isSecurityPromptFailure(err)) {
          return this.#formatSecurityPromptError(err);
        }
        return { delivered: false, reason: err?.message || "window_click_error" };
      });
      return this.#formatWindowClickOutcome(winRes, {
        fallbackText: isWriteOutcomeUnknown(winRes)
          ? `Window-local click outcome unknown (${winRes?.reason || "sent_unknown"}).`
          : `Window-local click unavailable (${winRes?.reason || "unavailable"}).`,
        mapReasonText: true,
      });
    }

    const reqWid = Number(ctx.requiredWindowId || 0);
    if (reqWid > 0) {
      return {
        ...this.#buildNotSentError("WINDOW_ROUTE_UNPROVEN", "Click route cannot prove the target window.", {
          fatal: cleanArgs.click_method === method || ctx.windowDelivery?.route === "ocu_pixel",
        }),
        code: "WINDOW_ROUTE_UNPROVEN",
      };
    }

    const isCoordPeerClick =
      !parsedRef?.hasElementRef && Number.isFinite(cleanArgs.x) && Number.isFinite(cleanArgs.y);
    if (isCoordPeerClick && method === "app_post") {
      const clickProof = evaluateScreenshotMetaProof(preMeta, {
        expectedPeerInstanceId: this.actionPeer?.agentInstanceId || null,
        targetWindowId: preMeta?.windowId || ctx.windowDelivery?.windowId || null,
        liveWindowObs: ctx.liveWindowObs || null,
        requireSingleWindow: true,
        requirePositiveWid: false,
      });
      if (ctx.windowDelivery?.route === "ocu_pixel" || !clickProof.proven) {
        return {
          isError: true,
          deliveryState: "not_sent",
          fatal: true,
          reason:
            clickProof.sameWindowProven && !clickProof.singleWindowProven
              ? "unproven_single_window"
              : clickProof.singleWindowProven
                ? "unproven_same_window"
                : "unproven_single_window",
          content: [
            {
              type: "text",
              text: "Coordinate click blocked (unproven_single_window): PID-only app_post requires proven single-window screenshot match.",
            },
          ],
        };
      }
    }
    return this.#callActionPeerWithRecovery(
      "click",
      { ...cleanArgs, click_method: method },
      app,
      {
        shouldFollow,
        allowAutoRefresh,
        operation,
        preMeta,
        preElement,
        requiredWindowId: reqWid > 0 ? reqWid : null,
        windowDelivery: ctx.windowDelivery || null,
        expectedAgentInstanceId: isCoordPeerClick
          ? preMeta?.actionScreenshotMeta?.peerInstanceId || null
          : null,
      }
    );
  }

  async #dispatchKeyMethod(toolName, method, ctx) {
    const {
      app,
      cleanArgs,
      preMeta,
      preSnapshot,
      shouldFollow,
      allowAutoRefresh,
      operation = null,
    } = ctx;
    const hotkeyBlock = this.#buildReservedHotkeyErrorIfBlocked(toolName, cleanArgs.key, operation);
    if (hotkeyBlock) {
      return hotkeyBlock;
    }
    if (Number(ctx.requiredWindowId) > 0 && method !== "window_key") {
      return this.#buildNotSentError("WINDOW_ROUTE_UNPROVEN", "Keyboard route cannot prove the target window.");
    }
    if (method === "window_key") {
      const jxaTrusted = await ctx.getJxaTrusted();
      if (!jxaTrusted) {
        return this.#buildJxaUntrustedError(
          "Window key delivery unavailable (jxa_accessibility_untrusted): grant Accessibility to osascript or use sky_key.",
          { fatal: cleanArgs.key_method === "window_key" }
        );
      }
      const reqWid = Number(ctx.requiredWindowId || 0) > 0 ? Number(ctx.requiredWindowId) : null;
      const targetWid = reqWid || preMeta?.tinyWindowOverride?.wid || preSnapshot?.windowId || preMeta?.windowId || null;
      const expectedProcessToken =
        ctx.windowDelivery?.processToken || preMeta?.processToken || null;
      const localKeyGate = await this.#prepareLocalSecurityBeforeWrite(
        {
          routeKind: toolName,
          pid: preMeta.pid,
          windowId: targetWid || null,
          requiresForegroundFocus: true,
        },
        operation
      );
      if (!localKeyGate.ok) {
        return localKeyGate.errorResult;
      }
      const beforeWriteCheck = localKeyGate.beforeWriteCheck;
      beforeWriteCheck();
      if (toolName === "press_key" && preMeta?.pid > 0 && typeof this.windowKeyFn === "function") {
        const keyRes = await this.#trackWrite(
          operation,
          this.windowKeyFn(preMeta.pid, cleanArgs.key, {
            axBridge: this.axBridge,
            windowTitle: preMeta?.windowTitle || "",
            wid: targetWid,
            requiredWindowId: reqWid,
            expectedProcessToken,
            syntheticTag: this.takeoverController?.syntheticEventTag || 0,
            beforeWriteCheck,
          }),
          "press_key:window_key"
        ).catch((err) => {
          this.#rethrowIfAborted(err);
          if (this.#isSecurityPromptFailure(err)) {
            return this.#formatSecurityPromptError(err);
          }
          return { delivered: false, reason: err?.message || "window_key_error" };
        });
        if (keyRes?.delivered) {
          return {
            isError: false,
            ...(keyRes.deliveryScope ? { deliveryScope: keyRes.deliveryScope } : {}),
            content: [{ type: "text", text: "ok" }],
          };
        }
        if (this.#isSecurityPromptFailure(keyRes)) {
          if (isWriteOutcomeUnknown(keyRes)) {
            return normalizeUnknownOutcomeResult(keyRes, `Window key delivery failed (${keyRes?.reason || "security_prompt"}).`);
          }
          return this.#formatSecurityPromptError(keyRes);
        }
        const keyReason = keyRes?.reason || "unavailable";
        if (isWriteOutcomeUnknown(keyRes)) {
          return normalizeUnknownOutcomeResult(keyRes, `Window key delivery failed (${keyReason}).`);
        }
        return {
          isError: true,
          deliveryState: keyRes?.deliveryState,
          reason: keyReason,
          fatal: keyReason !== "bridge_unavailable",
          content: [
            {
              type: "text",
              text: `Window key delivery failed (${keyReason}).`,
            },
          ],
        };
      }
      if (toolName === "type_text" && preMeta?.pid > 0 && typeof this.windowTextFn === "function") {
        const txtRes = await this.#trackWrite(
          operation,
          this.windowTextFn(preMeta.pid, String(cleanArgs.text ?? ""), {
            axBridge: this.axBridge,
            windowTitle: preMeta?.windowTitle || "",
            wid: targetWid,
            requiredWindowId: reqWid,
            expectedProcessToken,
            syntheticTag: this.takeoverController?.syntheticEventTag || 0,
            beforeWriteCheck,
          }),
          "type_text:window_key"
        ).catch((err) => {
          this.#rethrowIfAborted(err);
          if (this.#isSecurityPromptFailure(err)) {
            return this.#formatSecurityPromptError(err);
          }
          return { delivered: false, reason: err?.message || "window_text_error" };
        });
        if (txtRes?.delivered) {
          return {
            isError: false,
            ...(txtRes.deliveryScope ? { deliveryScope: txtRes.deliveryScope } : {}),
            content: [{ type: "text", text: "ok" }],
          };
        }
        if (this.#isSecurityPromptFailure(txtRes)) {
          if (isWriteOutcomeUnknown(txtRes)) {
            return normalizeUnknownOutcomeResult(txtRes, `Window text delivery failed (${txtRes?.reason || "security_prompt"}).`);
          }
          return this.#formatSecurityPromptError(txtRes);
        }
        const txtReason = txtRes?.reason || "unavailable";
        if (isWriteOutcomeUnknown(txtRes)) {
          return normalizeUnknownOutcomeResult(txtRes, `Window text delivery failed (${txtReason}).`);
        }
        return {
          isError: true,
          deliveryState: txtRes?.deliveryState,
          reason: txtReason,
          fatal: txtReason !== "bridge_unavailable" && txtReason !== "unicode_fn_unavailable",
          content: [
            {
              type: "text",
              text: `Window text delivery failed (${txtReason}).`,
            },
          ],
        };
      }
      return {
        isError: true,
        deliveryState: "not_sent",
        reason: "bridge_unavailable",
        content: [{ type: "text", text: "Window key bridge unavailable." }],
      };
    }

    return this.#callActionPeerWithRecovery(
      toolName,
      { ...cleanArgs, key_method: method },
      app,
      {
        shouldFollow,
        allowAutoRefresh,
        operation,
        preMeta,
        requiredWindowId: Number(ctx.requiredWindowId || 0) > 0 ? Number(ctx.requiredWindowId) : null,
        windowDelivery: ctx.windowDelivery || null,
      }
    );
  }

  async #executeBackgroundSetValueBypass(ctx) {
    const {
      app,
      cleanArgs,
      aliases,
      preAppKey,
      preMeta,
      preSnapshot,
      preElement,
      operation = null,
      routeScope = null,
    } = ctx;
    const liveBundleId = await this.#resolveBundleIdForTerminalCheck(preMeta);
    if (isTerminalBundleId(liveBundleId)) {
      return {
        ok: false,
        outcomeUnknown: false,
        result: this.#buildNotSentError(
          "terminal_app",
          "Background set_value sky_bypass blocked for terminal application (refusing cmd+a/BackSpace clear); use type_text instead."
        ),
      };
    }
    const jxaTrusted = await ctx.getJxaTrusted();
    if (
      !jxaTrusted &&
      this.editableFocusFn === verifyEditableTextFocus &&
      this.axBridge &&
      this.axBridge.enabled !== false &&
      typeof this.axBridge.verifyEditableFocus === "function"
    ) {
      return { ok: false };
    }
    const effectiveWid =
      routeScope?.windowId ||
      preMeta?.tinyWindowOverride?.wid ||
      preSnapshot?.windowId ||
      preMeta?.windowId ||
      null;
    const clickMethods = ctx.requiredWindowId > 0 && jxaTrusted ? ["window_post"] : this.focusPolicyGuard.planClick(
      { app, element_index: cleanArgs.element_index },
      aliases,
      { routeScope, windowPostAvailable: jxaTrusted }
    );
    const bypassClickCtx = {
      ...ctx,
      cleanArgs: { app, element_index: cleanArgs.element_index },
      parsedRef: {
        ok: true,
        hasElementRef: true,
        snapshotId: preSnapshot?.id || null,
        rawIndex: String(cleanArgs.element_index),
      },
    };

    let focusedOk = false;
    let focusedClickMethod = null;
    let lastClickRes = null;
    for (const method of clickMethods) {
      lastClickRes = await this.#dispatchClickMethod(method, bypassClickCtx);
      if (!lastClickRes?.isError) {
        focusedOk = true;
        focusedClickMethod = method;
        break;
      }
      if (isWriteOutcomeUnknown(lastClickRes)) {
        return {
          ok: false,
          outcomeUnknown: true,
          result: normalizeUnknownOutcomeResult(lastClickRes),
        };
      }
      if (lastClickRes?.fatal) break;
    }
    if (!focusedOk) {
      return lastClickRes?.fatal ? { ok: false, result: lastClickRes } : { ok: false };
    }
    if (ctx.focusScope && focusedClickMethod) {
      await ctx.focusScope.enforce(formatDeliveryRoute("click", focusedClickMethod), { routeScope });
    }

    const focusCheck =
      typeof this.editableFocusFn === "function"
        ? await this.editableFocusFn(preMeta?.pid, {
            axBridge: this.axBridge,
            snapshotId: preSnapshot?.id || null,
            elementIndex: cleanArgs.element_index,
            fallbackElementMeta: preElement,
            windowTitle: preMeta?.windowTitle || "",
            wid: effectiveWid,
          }).catch(() => ({ editable: false }))
        : { editable: false };
    if (!focusCheck?.editable) {
      return { ok: false };
    }

    const pressKeyMethods = ctx.requiredWindowId > 0
      ? (jxaTrusted ? ["window_key"] : [])
      : this.focusPolicyGuard.planKey("press_key", { app }, aliases, {
      routeScope,
      windowKeyAvailable: jxaTrusted,
    });
    const runBypassPressKey = async (key) => {
      for (const method of pressKeyMethods) {
        const res = await this.#dispatchKeyMethod("press_key", method, {
          ...ctx,
          cleanArgs: { app, key },
          allowAutoRefresh: false,
        });
        if (!res?.isError && ctx.focusScope) {
          await ctx.focusScope.enforce(formatDeliveryRoute("press_key", method), { routeScope });
        }
        if (isWriteOutcomeUnknown(res)) return normalizeUnknownOutcomeResult(res);
        if (!res?.isError || res?.fatal) return res;
      }
      return { isError: true };
    };

    const selAllRes = await runBypassPressKey("cmd+a");
    if (isWriteOutcomeUnknown(selAllRes)) {
      return {
        ok: false,
        outcomeUnknown: true,
        result: normalizeUnknownOutcomeResult(selAllRes),
      };
    }
    if (selAllRes?.isError) {
      if (selAllRes.deliveryState === "not_sent") {
        return {
          ok: false,
          outcomeUnknown: false,
          result: selAllRes,
        };
      }
      return { ok: false };
    }

    const clearRes = await runBypassPressKey("BackSpace");
    if (clearRes?.isError) {
      if (clearRes.deliveryState === "not_sent") {
        return {
          ok: false,
          outcomeUnknown: false,
          result: clearRes.content?.length
            ? clearRes
            : {
                ...clearRes,
                content: [{ type: "text", text: "Clearing field was not sent." }],
              },
        };
      }
      return {
        ok: false,
        outcomeUnknown: true,
        result: normalizeUnknownOutcomeResult(
          clearRes,
          "Clearing field failed with unknown outcome."
        ),
      };
    }

    const targetValue = String(cleanArgs.value ?? "");
    if (!targetValue.length) {
      return {
        ok: true,
        verified: false,
        result: {
          isError: false,
          content: [{ type: "text", text: "Value cleared via background sky_bypass." }],
        },
      };
    }

    if (
      preMeta?.pid > 0 &&
      !this.focusPolicyGuard.isMethodBlocked(aliases, "type_text", "ax_selected_text", {
        routeScope,
      }) &&
      typeof this.selectedTextInsertFn === "function" &&
      shouldAttemptSelectedTextFastPath(preAppKey, targetValue, { bundleId: liveBundleId })
    ) {
      let axIns = null;
      const selGate = await this.#prepareLocalSecurityBeforeWrite(
        {
          routeKind: "ax",
          pid: preMeta.pid,
          windowId: effectiveWid || null,
          requiresForegroundFocus: false,
        },
        operation
      );
      if (!selGate.ok) {
        return {
          ok: false,
          outcomeUnknown: true,
          result: normalizeUnknownOutcomeResult(
            selGate.errorResult,
            "Text insertion was blocked after the field was cleared."
          ),
        };
      }
      let axInsAborted = null;
      try {
        selGate.beforeWriteCheck();
        axIns = await this.#trackWrite(
          operation,
          this.selectedTextInsertFn(preMeta.pid, targetValue, {
            axBridge: this.axBridge,
            wid: effectiveWid,
            expectedBundleId: liveBundleId,
            expectedProcessToken: ctx.windowDelivery?.processToken || preMeta?.processToken || null,
            beforeWriteCheck: selGate.beforeWriteCheck,
          }),
          "set_value:ax_selected_text"
        );
      } catch (err) {
        if (err?.aborted || isWriteOutcomeUnknown(err)) {
          axInsAborted = err;
        } else if (this.#isSecurityPromptFailure(err)) {
          axIns = err;
        } else {
          axIns = null;
        }
      }
      if (axInsAborted) {
        return {
          ok: false,
          outcomeUnknown: true,
          result: sentUnknownError(
            `Background set_value bypass interrupted after clearing field (${axInsAborted?.message || "aborted"}).`,
            axInsAborted?.code === "WRITE_OUTCOME_UNKNOWN"
              ? "write_outcome_unknown"
              : "set_value_bypass_incomplete"
          ),
        };
      }
      if (axIns?.delivered) {
        return {
          ok: true,
          verified: Boolean(axIns.verified),
          result: {
            isError: false,
            content: [
              { type: "text", text: "Value set via background sky_bypass (AXSelectedText)." },
            ],
          },
        };
      }
      if (isWriteOutcomeUnknown(axIns)) {
        return {
          ok: false,
          outcomeUnknown: true,
          result: sentUnknownError(
            `Background set_value bypass failed (${axIns?.reason || "sent_unknown"}).`,
            axIns?.reason || "write_outcome_unknown"
          ),
        };
      }
      if (this.#isSecurityPromptFailure(axIns)) {
        return {
          ok: false,
          outcomeUnknown: true,
          result: normalizeUnknownOutcomeResult(axIns, "Text insertion was blocked after the field was cleared."),
        };
      }
      if (axIns?.reason && AX_SELECTED_TEXT_TERMINAL_REFUSAL_REASONS.has(axIns.reason)) {
        return {
          ok: false,
          outcomeUnknown: true,
          result: sentUnknownError(
            `Background set_value bypass failed after clearing field (${axIns.reason}).`,
            axIns.reason
          ),
        };
      }
    }

    const safeKeyText = focusCheck.singleLine
      ? targetValue.replace(/[\r\n\t]+/gu, " ")
      : targetValue.replace(/\t/gu, " ");
    const typeKeyMethods = ctx.requiredWindowId > 0
      ? (jxaTrusted ? ["window_key"] : [])
      : this.focusPolicyGuard.planKey("type_text", { app }, aliases, {
      routeScope,
      windowKeyAvailable: jxaTrusted,
    });
    let typeRes = null;
    for (const method of typeKeyMethods) {
      try {
        typeRes = await this.#dispatchKeyMethod("type_text", method, {
          ...ctx,
          cleanArgs: { app, text: safeKeyText },
          allowAutoRefresh: false,
        });
      } catch (err) {
        return {
          ok: false,
          outcomeUnknown: true,
          result: sentUnknownError(
            `Text bypass interrupted after clearing field (${err?.message || "aborted"}).`,
            err?.code === "WRITE_OUTCOME_UNKNOWN"
              ? "write_outcome_unknown"
              : "set_value_bypass_incomplete"
          ),
        };
      }
      if (!typeRes?.isError && ctx.focusScope) {
        await ctx.focusScope.enforce(formatDeliveryRoute("type_text", method), { routeScope });
      }
      if (isWriteOutcomeUnknown(typeRes)) {
        typeRes = normalizeUnknownOutcomeResult(typeRes);
        break;
      }
      if (!typeRes?.isError || typeRes?.fatal) break;
    }
    if (!typeRes || typeRes.isError) {
      return {
        ok: false,
        outcomeUnknown: true,
        result: normalizeUnknownOutcomeResult(
          typeRes,
          "Text bypass incomplete after clearing field.",
          typeRes?.reason || "set_value_bypass_incomplete"
        ),
      };
    }
    return {
      ok: true,
      verified: false,
      result: typeRes,
    };
  }

  #buildNotSentError(reason, text, { fatal = true } = {}) {
    return {
      isError: true,
      deliveryState: "not_sent",
      ...(fatal ? { fatal: true } : {}),
      ...(reason ? { reason } : {}),
      content: [{ type: "text", text }],
    };
  }

  #evaluateTinyOverrideProof(preMeta, ov, liveWindowObs = null) {
    const metaOvMatched = Boolean(
      !preMeta?.windowId ||
        !ov?.wid ||
        Number(ov.wid) === Number(preMeta.windowId) ||
        preMeta?.actionScreenshotMeta?.source === "tiny_window_override"
    );
    const liveWid = Number(liveWindowObs?.wid || liveWindowObs?.windowId || 0);
    const liveWidOk = !(liveWid > 0 && ov?.wid > 0 && liveWid !== Number(ov.wid));
    const lb = normalizeElementBounds(
      liveWindowObs?.windowBounds || liveWindowObs?.boundsPt || liveWindowObs?.bounds
    );
    const boundsOk = Boolean(
      !lb ||
        !ov?.bounds ||
        (Math.abs(lb.x - Number(ov.bounds.x || 0)) <= 2 &&
          Math.abs(lb.y - Number(ov.bounds.y || 0)) <= 2 &&
          Math.abs(lb.w - Number(ov.bounds.width || 0)) <= 2 &&
          Math.abs(lb.h - Number(ov.bounds.height || 0)) <= 2)
    );
    const ovMatched = Boolean(metaOvMatched && liveWidOk && boundsOk);
    const liveIds = Array.isArray(liveWindowObs?.windowIds)
      ? liveWindowObs.windowIds.map((x) => Number(x)).filter((x) => x > 0)
      : null;
    const singleWindowOk = Boolean(
      ovMatched &&
        liveWindowObs?.focusedExcludedWindow !== true &&
        isSingleWindowProven(preMeta?.actionScreenshotMeta) &&
        (!liveIds || (liveIds.length === 1 && (!(ov?.wid > 0) || liveIds[0] === Number(ov.wid))))
    );
    return { ovMatched, boundsOk, singleWindowOk };
  }

  async dispatch({
    boundFrame = null,
    name,
    app,
    cleanArgs,
    parsedRef,
    validatedSnapshot = null,
    validatedElement = null,
    shouldFollow = true,
    eventSource = "ai",
    fallbackDims = { width: 0, height: 0 },
    operation = null,
    windowDelivery = null,
    liveWindowObs = null,
    routeScope = null,
    focusScope = null,
  }) {
    let result = null;
    let actionRouteKey = name;
    let directDeliveryVerified = false;
    let actionEvent = null;

    const allowAutoRefresh = !boundFrame && !parsedRef?.snapshotId;
    const preMeta = boundFrame?.meta || (app ? this.registry.getMeta(app) : null);
    const aliases = app ? this.registry.aliasesFor(app, preMeta) : [];
    const preAppKey = preMeta?.bundleId || app || "";
    const preSnapshot =
      boundFrame?.snapshot ||
      validatedSnapshot ||
      (parsedRef?.snapshotId ? this.registry.ledger.getSnapshot(parsedRef.snapshotId) : null) ||
      this.registry.getLatestSnapshot(preAppKey);
    const preElement =
      validatedElement ||
      (parsedRef?.hasElementRef
        ? preSnapshot?.elements?.get(parsedRef.rawIndex) ||
          preMeta?.elements?.get(parsedRef.rawIndex) ||
          null
        : null);
    const preFrameDigest = preMeta?.lastImageDigest || null;
    const effectiveRouteScope =
      routeScope || this.#resolveRouteScope(preMeta, { snapshot: preSnapshot });
    const rawExplicitMethod =
      name === "click"
        ? cleanArgs?.click_method
        : name === "press_key" || name === "type_text"
          ? cleanArgs?.key_method
          : null;
    const modeCheck =
      name === "click"
        ? normalizeIngressDeliveryMode(cleanArgs?.click_method, { kind: "click" })
        : name === "press_key" || name === "type_text"
          ? normalizeIngressDeliveryMode(cleanArgs?.key_method, { kind: "key" })
          : { ok: true, value: undefined };
    if (!modeCheck.ok) {
      return {
        result: {
          isError: true,
          deliveryState: "not_sent",
          fatal: true,
          code: "UNSUPPORTED_DELIVERY_MODE",
          reason: "unsupported_delivery_mode",
          content: [{ type: "text", text: `Unsupported delivery mode: ${String(rawExplicitMethod)}` }],
        },
        actionRouteKey: null,
        requestedRoute: null,
        directDeliveryVerified: false,
        actionEvent: null,
        isStalePinnedRef: false,
        preAppKey,
        preSnapshot,
        preElement,
        preFrameDigest,
      };
    }
    const normalizedExplicitMethod =
      typeof modeCheck.value === "string" ? modeCheck.value.trim().toLowerCase() : "";
    const requestedRoute =
      normalizedExplicitMethod && normalizedExplicitMethod !== "auto"
        ? formatDeliveryRoute(name, normalizedExplicitMethod)
        : null;
    const requiredWindowId =
      Number(windowDelivery?.requiredWindowId || 0) > 0
        ? Number(windowDelivery.requiredWindowId)
        : windowDelivery?.pinned && Number(windowDelivery?.windowId || 0) > 0
          ? Number(windowDelivery.windowId)
          : parsedRef?.hasElementRef &&
              parsedRef?.snapshotId &&
              Number(preSnapshot?.windowId || preMeta?.windowId || 0) > 0
            ? Number(preSnapshot?.windowId || preMeta.windowId)
            : 0;
    recordDispatchAttemptWithCoverage(this.actionMetrics, {
      target: {
        pid:
          Number(
            preMeta?.pid ||
              windowDelivery?.pid ||
              effectiveRouteScope?.pid ||
              preSnapshot?.pid ||
              0
          ) || null,
        processToken:
          preMeta?.processToken ||
          windowDelivery?.processToken ||
          effectiveRouteScope?.processToken ||
          preSnapshot?.processToken ||
          null,
        windowId:
          Number(
            requiredWindowId ||
              windowDelivery?.windowId ||
              effectiveRouteScope?.windowId ||
              liveWindowObs?.wid ||
              preSnapshot?.windowId ||
              preMeta?.windowId ||
              0
          ) || null,
      },
      hasLiveStreamForTarget: this.hasLiveStreamForTarget,
    });
    let jxaTrustedPromise = null;
    const getJxaTrusted = () => {
      if (!jxaTrustedPromise) {
        jxaTrustedPromise = this.#isJxaPostTrusted();
      }
      return jxaTrustedPromise;
    };
    let normalizedArgs = cleanArgs ? { ...cleanArgs } : {};
    if (name === "click" && modeCheck.value !== undefined) {
      normalizedArgs.click_method = modeCheck.value;
    } else if ((name === "press_key" || name === "type_text") && modeCheck.value !== undefined) {
      normalizedArgs.key_method = modeCheck.value;
    }
    if (name === "click" && !parsedRef?.hasElementRef && !windowDelivery?.localPoint) {
      const cx = parseStrictFiniteCoord(normalizedArgs.x);
      const cy = parseStrictFiniteCoord(normalizedArgs.y);
      if (!Number.isFinite(cx) || !Number.isFinite(cy)) {
        return {
          result: this.#buildNotSentError(
            "invalid_coordinates",
            "Click requires either element_index or finite numeric x and y coordinates."
          ),
          actionRouteKey: requestedRoute || null,
          requestedRoute,
          directDeliveryVerified: false,
          actionEvent: null,
          isStalePinnedRef: false,
          preAppKey,
          preSnapshot,
          preElement,
          preFrameDigest,
        };
      }
      normalizedArgs.x = cx;
      normalizedArgs.y = cy;
    } else if (name === "drag" && !parsedRef?.hasElementRef) {
      const fx = parseStrictFiniteCoord(
        normalizedArgs.from_x !== undefined ? normalizedArgs.from_x : normalizedArgs.x
      );
      const fy = parseStrictFiniteCoord(
        normalizedArgs.from_y !== undefined ? normalizedArgs.from_y : normalizedArgs.y
      );
      const tx = parseStrictFiniteCoord(normalizedArgs.to_x);
      const ty = parseStrictFiniteCoord(normalizedArgs.to_y);
      if (!Number.isFinite(fx) || !Number.isFinite(fy) || !Number.isFinite(tx) || !Number.isFinite(ty)) {
        return {
          result: this.#buildNotSentError(
            "invalid_coordinates",
            "Coordinate drag requires finite numeric from_x, from_y, to_x, and to_y coordinates."
          ),
          actionRouteKey: requestedRoute || null,
          requestedRoute,
          directDeliveryVerified: false,
          actionEvent: null,
          isStalePinnedRef: false,
          preAppKey,
          preSnapshot,
          preElement,
          preFrameDigest,
        };
      }
      normalizedArgs.from_x = fx;
      normalizedArgs.from_y = fy;
      normalizedArgs.to_x = tx;
      normalizedArgs.to_y = ty;
    }
    cleanArgs = normalizedArgs;

    const ctx = {
      app,
      cleanArgs,
      parsedRef,
      aliases,
      preAppKey,
      preMeta,
      preSnapshot,
      preElement,
      shouldFollow,
      allowAutoRefresh,
      fallbackDims,
      operation,
      windowDelivery,
      requiredWindowId,
      liveWindowObs,
      routeScope: effectiveRouteScope,
      focusScope,
      getJxaTrusted,
    };

    if (name === "click") {
      const { normX, normY } = this.registry.resolveCursorNorm(app, cleanArgs, fallbackDims);
      const targetDesc = parsedRef?.hasElementRef
        ? this.registry.describeElement(app, cleanArgs.element_index)
        : windowDelivery?.localPoint
          ? `坐标 (${Math.round(windowDelivery.localPoint.x)}, ${Math.round(windowDelivery.localPoint.y)} pt)`
          : `坐标 (${Math.round(cleanArgs.x)}, ${Math.round(cleanArgs.y)})`;
      const rawOv = preMeta?.tinyWindowOverride || null;
      const ov =
        rawOv &&
        (!preMeta?.windowId ||
          !rawOv.wid ||
          rawOv.wid === preMeta.windowId ||
          preMeta?.actionScreenshotMeta?.source === "tiny_window_override")
          ? rawOv
          : null;
      const isCoordClickDispatch =
        !parsedRef?.hasElementRef &&
        Number.isFinite(cleanArgs.x) &&
        Number.isFinite(cleanArgs.y);

      if (windowDelivery?.route === "window_post") {
        const jxaTrusted = await getJxaTrusted();
        const targetPid = Number(windowDelivery.pid || preMeta?.pid || 0);
        if (!jxaTrusted) {
          actionRouteKey = formatDeliveryRoute("click", "window_post");
          result = this.#buildJxaUntrustedError(
            "Window-local click unavailable (jxa_accessibility_untrusted): grant Accessibility to osascript or use Open Computer Use routes.",
            { fatal: true }
          );
        } else if (!(targetPid > 0) || typeof this.windowClickFn !== "function") {
          actionRouteKey = formatDeliveryRoute("click", "window_post");
          result = {
            isError: true,
            deliveryState: "not_sent",
            fatal: true,
            reason: "bridge_unavailable",
            content: [{ type: "text", text: "Window-local click bridge unavailable." }],
          };
        } else {
          const wb = windowDelivery.windowBoundsPt || null;
          const ptWin =
            windowDelivery.localPoint && wb
              ? { x: (wb.x ?? 0) + windowDelivery.localPoint.x, y: (wb.y ?? 0) + windowDelivery.localPoint.y }
              : null;
          const winClickGate = await this.#prepareLocalSecurityBeforeWrite(
            {
              routeKind: "click",
              pid: targetPid,
              windowId: windowDelivery.windowId || null,
              pointPt: ptWin,
              requiresForegroundFocus: false,
            },
            operation
          );
          if (!winClickGate.ok) {
            actionRouteKey = formatDeliveryRoute("click", "window_post");
            result = winClickGate.errorResult;
          } else {
            const beforeWriteCheck = winClickGate.beforeWriteCheck;
            beforeWriteCheck();
            const winRes = await this.#trackWrite(
              operation,
              this.windowClickFn(targetPid, {
                axBridge: this.axBridge,
                localPoint: windowDelivery.localPoint,
                expectedWindowSize:
                  windowDelivery.expectedWindowSize ||
                  (wb ? { width: wb.width ?? wb.w, height: wb.height ?? wb.h } : null),
                wid: windowDelivery.windowId || null,
                requiredWindowId: requiredWindowId > 0 ? requiredWindowId : null,
                expectedProcessToken: windowDelivery.processToken || preMeta?.processToken || null,
                windowTitle: windowDelivery.windowTitle || preMeta?.windowTitle || "",
                windowBounds: wb
                  ? {
                      x: wb.x ?? 0,
                      y: wb.y ?? 0,
                      width: wb.width ?? wb.w,
                      height: wb.height ?? wb.h,
                    }
                  : null,
                button: cleanArgs.mouse_button || "left",
                clickCount: cleanArgs.click_count ?? 1,
                allowAppPostFallback:
                  requiredWindowId > 0 ? false : Boolean(windowDelivery.allowAppPostFallback),
                syntheticTag: this.takeoverController?.syntheticEventTag || 0,
                beforeWriteCheck,
              }),
              "click:window_post"
            ).catch((err) => {
              this.#rethrowIfAborted(err);
              if (this.#isSecurityPromptFailure(err)) {
                return this.#formatSecurityPromptError(err);
              }
              return { delivered: false, reason: err?.message || "window_click_error" };
            });
            actionRouteKey = formatDeliveryRoute("click", winRes?.method || "window_post");
            result = this.#formatWindowClickOutcome(winRes, {
              fallbackText: `Window-local click rejected (${winRes?.reason || "unavailable"}).`,
            });
          }
        }
      } else if (
        isCoordClickDispatch &&
        preMeta?.windowId > 0 &&
        preMeta?.actionHasScreenshot === false
      ) {
        actionRouteKey = requestedRoute || null;
        result = {
          isError: true,
          deliveryState: "not_sent",
          fatal: true,
          reason: "missing_screenshot_geometry",
          content: [
            {
              type: "text",
              text: "Current window has no matching screenshot geometry; run get_app_state before coordinate click.",
            },
          ],
        };
      } else if (
        isCoordClickDispatch &&
        windowDelivery?.route !== "ocu_pixel" &&
        isValidTinyOverrideGeometry(ov) &&
        preMeta?.pid > 0 &&
        typeof this.pointClickFn === "function"
      ) {
        const ovProof = this.#evaluateTinyOverrideProof(preMeta, ov, liveWindowObs);
        if (!isWithinTinyOverrideBounds(ov, cleanArgs.x, cleanArgs.y)) {
          actionRouteKey = requestedRoute || null;
          result = this.#buildNotSentError(
            "out_of_bounds",
            "Click coordinates are outside the current window screenshot bounds."
          );
        } else if (!ovProof.ovMatched) {
          actionRouteKey = requestedRoute || null;
          result = this.#buildNotSentError(
            "unproven_same_window",
            "Coordinate click blocked (unproven_same_window): tiny-window override does not match current target window."
          );
        } else {
          const { screenX, screenY } = mapTinyOverridePoint(ov, cleanArgs.x, cleanArgs.y);
          const ovGate = await this.#prepareLocalSecurityBeforeWrite(
            {
              routeKind: "click",
              pid: preMeta.pid,
              windowId: ov.wid || requiredWindowId || null,
              pointPt: { x: screenX, y: screenY },
              requiresForegroundFocus: false,
            },
            operation
          );
          if (!ovGate.ok) {
            actionRouteKey = requestedRoute || null;
            result = ovGate.errorResult;
          } else {
            const beforeWriteCheck = ovGate.beforeWriteCheck;
            beforeWriteCheck();
            const allowAppPostFallback =
              cleanArgs.click_method !== "window_post" &&
              windowDelivery?.route !== "ocu_pixel" &&
              ovProof.singleWindowOk &&
              !this.focusPolicyGuard.isMethodBlocked(aliases, "click", "app_post", {
                routeScope: effectiveRouteScope,
              });
            const rawClick = await this.#trackWrite(
              operation,
              this.pointClickFn(preMeta.pid, screenX, screenY, {
                button: cleanArgs.mouse_button || "left",
                clickCount: cleanArgs.click_count ?? 1,
                axBridge: this.axBridge,
                wid: ov.wid || null,
                bounds: ov.bounds,
                requiredWindowId: requiredWindowId || null,
                expectedProcessToken: windowDelivery?.processToken || preMeta?.processToken || null,
                allowAppPostFallback: requiredWindowId > 0 ? false : allowAppPostFallback,
                syntheticTag: this.takeoverController?.syntheticEventTag || 0,
                beforeWriteCheck,
              }),
              "click:point_override"
            ).catch((err) => {
              this.#rethrowIfAborted(err);
              if (this.#isSecurityPromptFailure(err)) {
                return this.#formatSecurityPromptError(err);
              }
              return { delivered: false, deliveryState: "not_sent", reason: err?.message || "point_click_error" };
            });
            if (this.#isSecurityPromptFailure(rawClick)) {
              actionRouteKey = formatDeliveryRoute("click", "point_override");
              result = this.#formatSecurityPromptError(rawClick);
            } else {
              const unpackedPt = unpackPointDispatchResult(
                rawClick,
                cleanArgs.click_method === "window_post" ? "window_post" : "app_post",
                "click"
              );
              actionRouteKey = formatDeliveryRoute("click", unpackedPt.method);
              result = unpackedPt.result;
            }
          }
        }
      } else {
        const regularCoordAuth =
          isCoordClickDispatch && (!windowDelivery?.route || windowDelivery.route === "ocu_pixel")
            ? this.#authorizeCoordDispatch(preMeta, {
                liveWindowObs,
                targetWindowId: windowDelivery?.windowId || null,
                windowSize: windowDelivery?.windowBoundsPt
                  ? {
                      width: windowDelivery.windowBoundsPt.width ?? windowDelivery.windowBoundsPt.w,
                      height: windowDelivery.windowBoundsPt.height ?? windowDelivery.windowBoundsPt.h,
                    }
                  : null,
                points: [[cleanArgs.x, cleanArgs.y]],
                actionLabel: "click",
              })
            : { ok: true };
        let lastRes = null;
        if (!regularCoordAuth.ok) {
          actionRouteKey = requestedRoute || null;
          lastRes = {
            isError: true,
            deliveryState: "not_sent",
            fatal: true,
            ...(requiredWindowId > 0 && regularCoordAuth.reason !== "out_of_bounds"
              ? { code: "WINDOW_ROUTE_UNPROVEN" }
              : {}),
            reason: regularCoordAuth.reason,
            content: [{ type: "text", text: regularCoordAuth.message }],
          };
        } else {
          const windowPostAvailable = await getJxaTrusted();
          const skipSkyClick = requiredWindowId > 0;
          const plannedMethods = this.focusPolicyGuard.planClick(cleanArgs, aliases, {
            routeScope: effectiveRouteScope,
            windowPostAvailable,
            skipSkyClick,
          });
          const isOcuPixel = windowDelivery?.route === "ocu_pixel";
          const methods = isOcuPixel
            ? plannedMethods.includes("sky_click")
              ? ["sky_click"]
              : []
            : plannedMethods;
          if (methods.length === 0) {
            actionRouteKey = requestedRoute || null;
            lastRes = {
              isError: true,
              deliveryState: "not_sent",
              fatal: true,
              code: skipSkyClick && isOcuPixel ? "WINDOW_ROUTE_UNPROVEN" : undefined,
              reason: isOcuPixel
                ? skipSkyClick
                  ? "WINDOW_ROUTE_UNPROVEN"
                  : "ocu_pixel_sky_click_blocked"
                : !windowPostAvailable
                  ? "jxa_accessibility_untrusted"
                  : "click_route_blocked",
              content: [
                {
                  type: "text",
                  text: isOcuPixel
                    ? "Click blocked: sky_click caused focus steals on this window and ocu_pixel cannot fall back to non-sky routes."
                    : !windowPostAvailable
                      ? "Click blocked: all OCU click routes caused focus steals on this window and window_post is unavailable (jxa_accessibility_untrusted)."
                      : "Click blocked: no compliant non-activating Delivery Route available for this window.",
                },
              ],
            };
          } else {
            for (const method of methods) {
              actionRouteKey = formatDeliveryRoute("click", method);
              lastRes = await this.#dispatchClickMethod(method, ctx);
              if (isWriteOutcomeUnknown(lastRes)) {
                lastRes = normalizeUnknownOutcomeResult(lastRes);
                break;
              }
              if (!lastRes?.isError || lastRes?.fatal) break;
            }
          }
        }

        if (
          lastRes?.isError &&
          !lastRes?.fatal &&
          !isWriteOutcomeUnknown(lastRes) &&
          cleanArgs.click_method !== "window_post" &&
          (cleanArgs.mouse_button || "left") === "right" &&
          parsedRef?.hasElementRef &&
          preMeta?.pid > 0 &&
          !this.focusPolicyGuard.isMethodBlocked(aliases, "click", "ax_show_menu", {
            routeScope: effectiveRouteScope,
          }) &&
          typeof this.contextMenuFallbackFn === "function"
        ) {
          const ctxMenuGate = await this.#prepareLocalSecurityBeforeWrite(
            {
              routeKind: "ax",
              pid: preMeta.pid,
              windowId: requiredWindowId || effectiveRouteScope?.windowId || null,
              requiresForegroundFocus: false,
            },
            operation
          );
          if (!ctxMenuGate.ok) {
            actionRouteKey = formatDeliveryRoute("click", "ax_show_menu");
            lastRes = ctxMenuGate.errorResult;
          } else {
            const beforeWriteCheck = ctxMenuGate.beforeWriteCheck;
            beforeWriteCheck();
            const menuRes = await this.#trackWrite(
              operation,
              this.contextMenuFallbackFn(preMeta.pid, preElement, {
                axBridge: this.axBridge,
                snapshotId: preSnapshot?.id || null,
                elementIndex: parsedRef.rawIndex,
                windowTitle: preMeta?.windowTitle || "",
                wid: effectiveRouteScope?.windowId || null,
                requiredWindowId: requiredWindowId > 0 ? requiredWindowId : null,
                beforeWriteCheck,
              }),
              "click:ax_show_menu"
            ).catch((err) => {
              this.#rethrowIfAborted(err);
              if (this.#isSecurityPromptFailure(err)) {
                return this.#formatSecurityPromptError(err);
              }
              return null;
            });
            if (menuRes?.delivered) {
              actionRouteKey = formatDeliveryRoute("click", "ax_show_menu");
              directDeliveryVerified = Boolean(menuRes.verified);
              lastRes = {
                isError: false,
                content: [{ type: "text", text: "Context menu triggered via AXShowMenu." }],
              };
            } else if (this.#isSecurityPromptFailure(menuRes)) {
              actionRouteKey = formatDeliveryRoute("click", "ax_show_menu");
              lastRes =
                menuRes?.deliveryState === "sent_unknown"
                  ? normalizeUnknownOutcomeResult(
                      menuRes,
                      `Context menu interrupted via AXShowMenu (${menuRes?.reason || "security_prompt"}).`
                    )
                  : this.#formatSecurityPromptError(menuRes);
            } else if (menuRes?.deliveryState === "sent_unknown") {
              actionRouteKey = formatDeliveryRoute("click", "ax_show_menu");
              lastRes = sentUnknownError(
                `Context menu trigger outcome unknown via AXShowMenu (${menuRes?.reason || "sent_unknown"}).`,
                menuRes?.reason || "write_outcome_unknown"
              );
            }
          }
        }
        result = lastRes;
      }

      const clickPrefix =
        (cleanArgs.mouse_button || "left") === "right"
          ? "右键点击"
          : (cleanArgs.click_count ?? 1) >= 2
            ? "双击"
            : "点击";
      const meta = this.registry.getMeta(app);
      const resolvedWinPt = this.registry.resolveActionWindowPoint(
        app,
        windowDelivery?.localPoint
          ? {
              ...cleanArgs,
              windowPointPt: windowDelivery.localPoint,
              windowId: windowDelivery.windowId,
            }
          : cleanArgs,
        preElement
      );
      const evtNormX =
        Number.isFinite(windowDelivery?.normX) ? windowDelivery.normX : normX;
      const evtNormY =
        Number.isFinite(windowDelivery?.normY) ? windowDelivery.normY : normY;
      actionEvent = {
        type: "click",
        label: `${clickPrefix} · ${targetDesc}`,
        source: eventSource,
        normX: evtNormX,
        normY: evtNormY,
        ...(resolvedWinPt?.windowPointPt ? { windowPointPt: resolvedWinPt.windowPointPt } : {}),
        ...(resolvedWinPt?.windowId ? { windowId: resolvedWinPt.windowId } : {}),
        app: meta?.appDisplayName || app,
        targetApp: meta?.bundleId || app,
      };
    } else if (name === "type_text" || name === "press_key") {
      let lastRes = this.#buildReservedHotkeyErrorIfBlocked(name, cleanArgs.key, operation);
      const liveBundleId =
        !lastRes && name === "type_text"
          ? await this.#resolveBundleIdForTerminalCheck(preMeta)
          : null;
      if (lastRes) {
        // Blocked before dispatching any key event
      } else if (
        name === "type_text" &&
        (!cleanArgs.key_method || cleanArgs.key_method === "auto") &&
        preMeta?.pid > 0 &&
        !isTerminalBundleId(liveBundleId) &&
        !this.focusPolicyGuard.isMethodBlocked(aliases, "type_text", "ax_selected_text", {
          routeScope: effectiveRouteScope,
        }) &&
        typeof this.selectedTextInsertFn === "function" &&
        shouldAttemptSelectedTextFastPath(preAppKey, cleanArgs.text, { bundleId: liveBundleId })
      ) {
        const axTxtGate = await this.#prepareLocalSecurityBeforeWrite(
          {
            routeKind: "ax",
            pid: preMeta.pid,
            windowId: requiredWindowId || effectiveRouteScope?.windowId || null,
            requiresForegroundFocus: false,
          },
          operation
        );
        if (!axTxtGate.ok) {
          actionRouteKey = formatDeliveryRoute("type_text", "ax_selected_text");
          lastRes = axTxtGate.errorResult;
        } else {
          const beforeWriteCheck = axTxtGate.beforeWriteCheck;
          beforeWriteCheck();
          const axRes = await this.#trackWrite(
            operation,
            this.selectedTextInsertFn(preMeta.pid, cleanArgs.text, {
              axBridge: this.axBridge,
              wid: requiredWindowId || effectiveRouteScope?.windowId || null,
              expectedBundleId: liveBundleId,
              expectedProcessToken: windowDelivery?.processToken || preMeta?.processToken || null,
              beforeWriteCheck,
            }),
            "type_text:ax_selected_text"
          ).catch((err) => {
            this.#rethrowIfAborted(err);
            if (this.#isSecurityPromptFailure(err)) {
              return this.#formatSecurityPromptError(err);
            }
            return null;
          });
          if (axRes?.delivered) {
            actionRouteKey = formatDeliveryRoute("type_text", "ax_selected_text");
            directDeliveryVerified = Boolean(axRes.verified);
            lastRes = {
              isError: false,
              content: [{ type: "text", text: "Text inserted via AXSelectedText." }],
            };
          } else if (this.#isSecurityPromptFailure(axRes)) {
            actionRouteKey = formatDeliveryRoute("type_text", "ax_selected_text");
            lastRes =
              isWriteOutcomeUnknown(axRes)
                ? normalizeUnknownOutcomeResult(axRes, "Text insertion interrupted by security prompt.")
                : this.#formatSecurityPromptError(axRes);
          } else if (isWriteOutcomeUnknown(axRes)) {
            actionRouteKey = formatDeliveryRoute("type_text", "ax_selected_text");
            lastRes = sentUnknownError(
              `Text insertion outcome unknown via AXSelectedText (${axRes?.reason || "sent_unknown"}).`,
              axRes?.reason || "write_outcome_unknown"
            );
          } else if (axRes?.reason && AX_SELECTED_TEXT_TERMINAL_REFUSAL_REASONS.has(axRes.reason)) {
            actionRouteKey = formatDeliveryRoute("type_text", "ax_selected_text");
            lastRes = this.#buildNotSentError(
              axRes.reason,
              `Text insertion blocked via AXSelectedText (${axRes.reason}).`
            );
          }
        }
      }

      if (!lastRes) {
        const windowKeyAvailable = await getJxaTrusted();
        const methods = requiredWindowId > 0 && (!cleanArgs.key_method || cleanArgs.key_method === "auto")
          ? (windowKeyAvailable ? ["window_key"] : [])
          : this.focusPolicyGuard.planKey(name, cleanArgs, aliases, {
          routeScope: effectiveRouteScope,
          windowKeyAvailable,
        });
        if (methods.length === 0) {
          actionRouteKey = requestedRoute || null;
          lastRes = {
            isError: true,
            deliveryState: "not_sent",
            fatal: true,
            reason: !windowKeyAvailable ? "jxa_accessibility_untrusted" : "key_route_blocked",
            content: [
              {
                type: "text",
                text: !windowKeyAvailable
                  ? `${name} blocked: sky_key caused focus steals on this window and window_key is unavailable (jxa_accessibility_untrusted).`
                  : `${name} blocked: no compliant non-activating key Delivery Route available.`,
              },
            ],
          };
        } else {
          for (const method of methods) {
            actionRouteKey = formatDeliveryRoute(name, method);
            lastRes = await this.#dispatchKeyMethod(name, method, ctx);
            if (isWriteOutcomeUnknown(lastRes)) {
              lastRes = normalizeUnknownOutcomeResult(lastRes);
              break;
            }
            if (!lastRes?.isError || lastRes?.fatal) break;
          }
        }
      }

      result = lastRes;
      const preview =
        name === "type_text"
          ? `输入（${String(cleanArgs.text || "").length} 字符）`
          : `按键 ${cleanArgs.key}`;
      const meta = this.registry.getMeta(app);
      actionEvent = {
        type: "key",
        label: preview,
        source: eventSource,
        app: meta?.appDisplayName || app,
        targetApp: meta?.bundleId || app,
      };
    } else {
      const ov = preMeta?.tinyWindowOverride;
      const startX = Number.isFinite(cleanArgs.from_x) ? cleanArgs.from_x : cleanArgs.x;
      const startY = Number.isFinite(cleanArgs.from_y) ? cleanArgs.from_y : cleanArgs.y;

      if (name === "drag" && requiredWindowId > 0) {
        result = this.#buildNotSentError("WINDOW_ROUTE_UNPROVEN", "Drag route cannot prove the target window.");
      } else if (
        name === "drag" &&
        Number.isFinite(startX) &&
        Number.isFinite(startY) &&
        Number.isFinite(cleanArgs.to_x) &&
        Number.isFinite(cleanArgs.to_y) &&
        isValidTinyOverrideGeometry(ov) &&
        preMeta?.pid > 0 &&
        typeof this.pointDragFn === "function"
      ) {
        const ovProof = this.#evaluateTinyOverrideProof(preMeta, ov, liveWindowObs);
        if (
          !isWithinTinyOverrideBounds(ov, startX, startY) ||
          !isWithinTinyOverrideBounds(ov, cleanArgs.to_x, cleanArgs.to_y)
        ) {
          actionRouteKey = requestedRoute || null;
          result = this.#buildNotSentError(
            "out_of_bounds",
            "Drag coordinates are outside the current window screenshot bounds."
          );
        } else if (!ovProof.ovMatched) {
          actionRouteKey = requestedRoute || null;
          result = this.#buildNotSentError(
            "unproven_same_window",
            "Coordinate drag blocked (unproven_same_window): tiny-window override does not match current target window."
          );
        } else if (!ovProof.singleWindowOk) {
          actionRouteKey = requestedRoute || null;
          result = this.#buildNotSentError(
            "unproven_single_window",
            "Coordinate drag blocked (unproven_single_window): PID-level tiny-window drag requires a proven single-window screenshot match."
          );
        } else if (
          windowDelivery?.route === "ocu_pixel" ||
          this.focusPolicyGuard.isMethodBlocked(aliases, "drag", "app_post", {
            routeScope: effectiveRouteScope,
          })
        ) {
          actionRouteKey = requestedRoute || null;
          result = this.#buildNotSentError(
            windowDelivery?.route === "ocu_pixel" ? "ocu_pixel_drag_blocked" : "drag_route_blocked",
            "Coordinate drag blocked: PID-level drag:app_post is unavailable or blocked for this window."
          );
        } else {
          actionRouteKey = formatDeliveryRoute("drag", "app_post");
          const fromPt = mapTinyOverridePoint(ov, startX, startY);
          const toPt = mapTinyOverridePoint(ov, cleanArgs.to_x, cleanArgs.to_y);
          const dragGate = await this.#prepareLocalSecurityBeforeWrite(
            {
              routeKind: "drag",
              pid: preMeta.pid,
              windowId: ov.wid || requiredWindowId || null,
              dragStartPt: { x: fromPt.screenX, y: fromPt.screenY },
              dragEndPt: { x: toPt.screenX, y: toPt.screenY },
              requiresForegroundFocus: false,
            },
            operation
          );
          if (!dragGate.ok) {
            result = dragGate.errorResult;
          } else {
            const beforeWriteCheck = dragGate.beforeWriteCheck;
            beforeWriteCheck();
            const dragRes = await this.#trackWrite(
              operation,
              this.pointDragFn(
                preMeta.pid,
                fromPt.screenX,
                fromPt.screenY,
                toPt.screenX,
                toPt.screenY,
                {
                  syntheticTag: this.takeoverController?.syntheticEventTag || 0,
                  beforeWriteCheck,
                }
              ),
              "drag:app_post"
            ).catch((err) => {
              this.#rethrowIfAborted(err);
              if (this.#isSecurityPromptFailure(err)) {
                return this.#formatSecurityPromptError(err);
              }
              return { delivered: false, deliveryState: "not_sent", reason: err?.message || "point_drag_error" };
            });
            result = this.#isSecurityPromptFailure(dragRes)
              ? this.#formatSecurityPromptError(dragRes)
              : unpackPointDispatchResult(dragRes, "app_post", "drag").result;
          }
        }
      } else {
        let handledViaBypass = false;
        if (name === "scroll" && windowDelivery?.route === "window_post" && typeof this.windowScrollFn === "function") {
          const jxaTrusted = await getJxaTrusted();
          const targetPid = Number(windowDelivery.pid || preMeta?.pid || 0);
          if (!jxaTrusted) {
            actionRouteKey = formatDeliveryRoute("scroll", "window_post_scroll");
            result = this.#buildJxaUntrustedError(
              "Window-local scroll unavailable (jxa_accessibility_untrusted).",
              { fatal: true }
            );
            handledViaBypass = true;
          } else if (targetPid > 0) {
            const winScrollGate = await this.#prepareLocalSecurityBeforeWrite(
              {
                routeKind: "scroll",
                pid: targetPid,
                windowId: windowDelivery.windowId || null,
                requiresForegroundFocus: false,
              },
              operation
            );
            if (!winScrollGate.ok) {
              actionRouteKey = formatDeliveryRoute("scroll", "window_post_scroll");
              result = winScrollGate.errorResult;
              handledViaBypass = true;
            } else {
              const beforeWriteCheck = winScrollGate.beforeWriteCheck;
              beforeWriteCheck();
              const wb = windowDelivery.windowBoundsPt || null;
              const winScroll = await this.#trackWrite(
                operation,
                this.windowScrollFn(targetPid, {
                  axBridge: this.axBridge,
                  direction: cleanArgs.direction,
                  pages: cleanArgs.pages,
                  wid: windowDelivery.windowId || null,
                  requiredWindowId: requiredWindowId > 0 ? requiredWindowId : null,
                  expectedProcessToken: windowDelivery.processToken || preMeta?.processToken || null,
                  windowBounds: wb
                    ? {
                        x: wb.x ?? 0,
                        y: wb.y ?? 0,
                        width: wb.width ?? wb.w,
                        height: wb.height ?? wb.h,
                      }
                    : null,
                  windowTitle: windowDelivery.windowTitle || preMeta?.windowTitle || "",
                  localPoint: windowDelivery.localPoint || null,
                  allowAppPostFallback:
                    requiredWindowId > 0 ? false : Boolean(windowDelivery.allowAppPostFallback),
                  syntheticTag: this.takeoverController?.syntheticEventTag || 0,
                  beforeWriteCheck,
                }),
                "scroll:window_post_scroll"
              ).catch((err) => {
                this.#rethrowIfAborted(err);
                if (this.#isSecurityPromptFailure(err)) {
                  return this.#formatSecurityPromptError(err);
                }
                return null;
              });
              actionRouteKey = formatDeliveryRoute(
                "scroll",
                winScroll?.method || "window_post_scroll"
              );
              result = winScroll?.delivered
                ? { isError: false, content: [{ type: "text", text: "Scrolled via window_post_scroll." }] }
                : this.#isSecurityPromptFailure(winScroll)
                  ? isWriteOutcomeUnknown(winScroll)
                    ? normalizeUnknownOutcomeResult(
                        winScroll,
                        `Window-local scroll failed (${winScroll?.reason || "security_prompt"}).`
                      )
                    : this.#formatSecurityPromptError(winScroll)
                  : isWriteOutcomeUnknown(winScroll)
                    ? normalizeUnknownOutcomeResult(
                        winScroll,
                        `Window-local scroll failed (${winScroll?.reason || "unavailable"}).`
                      )
                    : {
                        isError: true,
                        ...(winScroll?.deliveryState ? { deliveryState: winScroll.deliveryState } : {}),
                        ...(winScroll?.reason ? { reason: winScroll.reason } : {}),
                        ...(winScroll?.fatal ? { fatal: true } : {}),
                        content: [
                          {
                            type: "text",
                            text: `Window-local scroll failed (${winScroll?.reason || "unavailable"}).`,
                          },
                        ],
                      };
              handledViaBypass = true;
            }
          }
        }
        if (!handledViaBypass && name === "set_value") {
          actionRouteKey = formatDeliveryRoute("set_value", "native");
          const hasPriorNativeSteal = this.focusPolicyGuard.hasPriorStealForScope(
            aliases,
            ["set_value:native", "set_value"],
            effectiveRouteScope
          );
          if (parsedRef?.hasElementRef && !preElement?.isSecure && hasPriorNativeSteal) {
            const bypass = await this.#executeBackgroundSetValueBypass(ctx);
            if (bypass?.ok) {
              handledViaBypass = true;
              actionRouteKey = formatDeliveryRoute("set_value", "sky_bypass");
              directDeliveryVerified = Boolean(bypass.verified);
              result = bypass.result;
            } else if (bypass?.outcomeUnknown) {
              handledViaBypass = true;
              actionRouteKey = formatDeliveryRoute("set_value", "sky_bypass");
              result = normalizeUnknownOutcomeResult(
                bypass.result,
                "Background set_value bypass outcome unknown; blocked native fallback.",
                "set_value_bypass_unknown"
              );
            } else if (bypass?.result) {
              handledViaBypass = true;
              actionRouteKey = formatDeliveryRoute("set_value", "sky_bypass");
              result = bypass.result;
            }
          }
        }

        if (!handledViaBypass) {
          const hasDragStartCoords = Number.isFinite(startX) && Number.isFinite(startY);
          const hasDragEndCoords =
            Number.isFinite(cleanArgs.to_x) && Number.isFinite(cleanArgs.to_y);
          const dragPoints = [];
          if (hasDragStartCoords) dragPoints.push([startX, startY]);
          if (hasDragEndCoords) dragPoints.push([cleanArgs.to_x, cleanArgs.to_y]);
          const isCoordDragDispatch =
            name === "drag" && (hasDragStartCoords || hasDragEndCoords);
          const coordDragAuth = isCoordDragDispatch
            ? this.#authorizeCoordDispatch(preMeta, {
                liveWindowObs,
                requireSingleWindow: true,
                points: dragPoints,
                actionLabel: "drag",
              })
            : { ok: true };
          if (!coordDragAuth.ok) {
            actionRouteKey = requestedRoute || null;
            result = {
              isError: true,
              deliveryState: "not_sent",
              fatal: true,
              reason: coordDragAuth.reason,
              content: [{ type: "text", text: coordDragAuth.message }],
            };
          } else {
            result = await this.#callActionPeerWithRecovery(name, cleanArgs, app, {
              shouldFollow,
              allowAutoRefresh,
              operation,
              preMeta,
              preElement,
              expectedAgentInstanceId: isCoordDragDispatch
                ? coordDragAuth.proof?.peerInstanceId || preMeta?.actionScreenshotMeta?.peerInstanceId || null
                : null,
            });
          }
        }

        if (
          name === "scroll" &&
          result?.isError &&
          !result?.fatal &&
          !isWriteOutcomeUnknown(result) &&
          preMeta?.pid > 0 &&
          (!windowDelivery || windowDelivery.allowAppPostFallback !== false) &&
          !this.focusPolicyGuard.isMethodBlocked(aliases, "scroll", "ax_scrollbar", {
            routeScope: effectiveRouteScope,
          }) &&
          typeof this.axScrollFallbackFn === "function"
        ) {
          const axScrollGate = await this.#prepareLocalSecurityBeforeWrite(
            {
              routeKind: "scroll",
              pid: preMeta.pid,
              windowId: requiredWindowId || effectiveRouteScope?.windowId || null,
              requiresForegroundFocus: false,
            },
            operation
          );
          if (!axScrollGate.ok) {
            actionRouteKey = formatDeliveryRoute("scroll", "ax_scrollbar");
            result = axScrollGate.errorResult;
          } else {
            const beforeWriteCheck = axScrollGate.beforeWriteCheck;
            beforeWriteCheck();
            const axScroll = await this.#trackWrite(
            operation,
            this.axScrollFallbackFn(
              preMeta.pid,
              preElement,
              cleanArgs.direction,
              cleanArgs.pages,
              {
                axBridge: this.axBridge,
                snapshotId: preSnapshot?.id || null,
                elementIndex: parsedRef?.hasElementRef ? parsedRef.rawIndex : null,
                windowTitle: preMeta?.windowTitle || "",
                wid: effectiveRouteScope?.windowId || null,
                requiredWindowId: requiredWindowId > 0 ? requiredWindowId : null,
                beforeWriteCheck,
              }
            ),
            "scroll:ax_scrollbar"
          ).catch((err) => {
            this.#rethrowIfAborted(err);
            if (this.#isSecurityPromptFailure(err)) {
              return this.#formatSecurityPromptError(err);
            }
            return null;
          });
          if (axScroll?.delivered) {
            actionRouteKey = formatDeliveryRoute("scroll", "ax_scrollbar");
            directDeliveryVerified = Boolean(axScroll.verified);
            result = {
              isError: false,
              content: [{ type: "text", text: "Scrolled via AXScrollBar." }],
            };
          } else if (this.#isSecurityPromptFailure(axScroll)) {
            actionRouteKey = formatDeliveryRoute("scroll", "ax_scrollbar");
            result = isWriteOutcomeUnknown(axScroll)
              ? normalizeUnknownOutcomeResult(
                  axScroll,
                  `Scroll interrupted via AXScrollBar (${axScroll?.reason || "security_prompt"}).`
                )
              : this.#formatSecurityPromptError(axScroll);
          } else if (axScroll?.deliveryState === "sent_unknown") {
            actionRouteKey = formatDeliveryRoute("scroll", "ax_scrollbar");
            result = sentUnknownError(
              `Scroll outcome unknown via AXScrollBar (${axScroll?.reason || "sent_unknown"}).`,
              axScroll?.reason || "write_outcome_unknown"
            );
          }
          }
        }
      }

      const meta = this.registry.getMeta(app);
      const w = meta?.actionFrameWidth || fallbackDims.width || 0;
      const h = meta?.actionFrameHeight || fallbackDims.height || 0;
      const { normX, normY } =
        name === "drag" &&
        w > 0 &&
        h > 0 &&
        Number.isFinite(cleanArgs.to_x) &&
        Number.isFinite(cleanArgs.to_y)
          ? { normX: cleanArgs.to_x / w, normY: cleanArgs.to_y / h }
          : this.registry.resolveCursorNorm(app, cleanArgs, fallbackDims);
      const dragTargetText =
        Number.isFinite(cleanArgs.to_x) && Number.isFinite(cleanArgs.to_y)
          ? `(${Math.round(cleanArgs.to_x)}, ${Math.round(cleanArgs.to_y)})`
          : parsedRef?.hasElementRef
            ? this.registry.describeElement(app, cleanArgs.element_index)
            : "目标位置";
      const actionLabels = {
        scroll: `滚动 ${cleanArgs.direction} (${cleanArgs.pages ?? 1} 页)`,
        drag: `拖拽 → ${dragTargetText}`,
        set_value: `填写 ${this.registry.describeElement(app, cleanArgs.element_index)}`,
        select_text: `选中文本（${String(cleanArgs.text || "").length} 字符）`,
        perform_secondary_action: `动作 ${cleanArgs.action} · ${this.registry.describeElement(app, cleanArgs.element_index)}`,
      };
      const resolvedWinPt = this.registry.resolveActionWindowPoint(
        app,
        name === "drag" && Number.isFinite(cleanArgs.to_x) && Number.isFinite(cleanArgs.to_y)
          ? { ...cleanArgs, x: cleanArgs.to_x, y: cleanArgs.to_y }
          : cleanArgs,
        preElement
      );
      actionEvent = {
        type: name,
        label: actionLabels[name] || name,
        source: eventSource,
        normX,
        normY,
        ...(resolvedWinPt?.windowPointPt ? { windowPointPt: resolvedWinPt.windowPointPt } : {}),
        ...(resolvedWinPt?.windowId ? { windowId: resolvedWinPt.windowId } : {}),
        app: meta?.appDisplayName || app,
        targetApp: meta?.bundleId || app,
      };
    }

    // The receipt describes the AI's dispatched target, not a later cache update.
    const metaNow = eventSource === "ai" ? preMeta : app ? this.registry.getMeta(app) : null;
    const dispatchTarget = Object.freeze({
      bundleId: metaNow?.bundleId || preMeta?.bundleId || preSnapshot?.bundleId || null,
      pid:
        Number(
          metaNow?.pid ||
            preMeta?.pid ||
            windowDelivery?.pid ||
            effectiveRouteScope?.pid ||
            preSnapshot?.pid ||
            0
        ) || null,
      processToken:
        metaNow?.processToken ||
        preMeta?.processToken ||
        windowDelivery?.processToken ||
        effectiveRouteScope?.processToken ||
        preSnapshot?.processToken ||
        null,
      windowId:
        Number(
          result?.wid ||
            requiredWindowId ||
            windowDelivery?.windowId ||
            effectiveRouteScope?.windowId ||
            liveWindowObs?.wid ||
            preSnapshot?.windowId ||
            metaNow?.windowId ||
            preMeta?.windowId ||
            0
        ) || null,
    });
    const queryTerm = extractReusableQueryTerm({
      toolName: name,
      cleanArgs,
      preElement,
      isSecure: Boolean(preElement?.isSecure),
    });

    if (
      !isWriteOutcomeUnknown(result) &&
      parsedRef?.snapshotId &&
      result?.isError &&
      STALE_SNAPSHOT_RE.test(extractResultText(result))
    ) {
      const latestNow = this.registry.getLatestSnapshot(preAppKey);
      const staleRes = buildStaleRefToolResult({
        errorCode: "STALE_REF",
        message: `Native AX cache invalidated for pinned ref '${parsedRef.displayRef}'. Call get_app_state before retrying.`,
        currentSnapshotId: latestNow?.id || null,
      });
      attachDeliveryReceipt(
        staleRes,
        buildActionReceipt({
          dispatch: "not_sent",
          effect: "not_checked",
          code: "STALE_REF",
          route: actionRouteKey,
          requestedRoute,
          deliveryScope: result?.deliveryScope,
          target: dispatchTarget,
          queryTerm,
        })
      );
      return {
        result: staleRes,
        actionRouteKey,
        requestedRoute,
        directDeliveryVerified,
        dispatchTarget,
        actionEvent,
        isStalePinnedRef: true,
        preAppKey,
        preSnapshot,
        preElement,
        preFrameDigest,
      };
    }

    if (result?.isError) {
      if (!result._sameWindowRejectRecorded && this.actionMetrics?.recordSameWindowReject(result)) {
        result._sameWindowRejectRecorded = true;
      }
      const isUnknown = isWriteOutcomeUnknown(result);
      if (isUnknown) {
        this.actionMetrics?.recordDispatchUnknown();
      }
      if (this.#isSecurityPromptFailure(result) && !result._promptRefusalRecorded) {
        this.actionMetrics?.recordPromptRefusal();
        result._promptRefusalRecorded = true;
      }
      const errReceipt = buildActionReceipt({
        dispatch: isUnknown ? "sent_unknown" : "not_sent",
        effect: "not_checked",
        code: isUnknown ? "WRITE_OUTCOME_UNKNOWN" : result.code || result.reason || undefined,
        route: actionRouteKey,
        requestedRoute,
        deliveryScope: result?.deliveryScope,
        target: dispatchTarget,
        queryTerm,
      });
      if (isUnknown) {
        result = appendResultFooter(result, formatShortReceiptFooter(errReceipt));
      }
      attachDeliveryReceipt(result, errReceipt);
    }

    return {
      result,
      actionRouteKey,
      requestedRoute,
      directDeliveryVerified,
      dispatchTarget,
      actionEvent,
      isStalePinnedRef: false,
      preAppKey,
      preSnapshot,
      preElement,
      preFrameDigest,
    };
  }

  // Only after dispatch has succeeded. An observation's not_sent refers to that
  // read, never to the prior write. Keep the target captured at delivery time.
  interruptedReadBack({ result, actionRouteKey, requestedRoute, dispatchTarget }, err) {
    const receipt = buildActionReceipt({
      dispatch: "sent", effect: "unconfirmed", code: err.code,
      route: actionRouteKey, requestedRoute, deliveryScope: result?.deliveryScope,
      target: dispatchTarget,
    });
    return {
      result: attachDeliveryReceipt({
        isError: true, fatal: true, reason: err.code, deliveryState: "sent",
        content: [{ type: "text", text: `[${err.code}] ${receipt.hint}` }],
      }, receipt),
      verified: false, actionRouteKey, requestedRoute,
      deliveryStatus: toLegacyDeliveryStatus(receipt),
      deliveryReceipt: toLegacyDeliveryReceipt(receipt),
      structuredContent: receipt,
    };
  }

  async verifyAndFormatReadBack({
    name,
    cleanArgs,
    parsedRef,
    result,
    actionRouteKey,
    requestedRoute = null,
    directDeliveryVerified = false,
    dispatchTarget = null,
    preAppKey,
    preSnapshot,
    preElement,
    preFrameDigest,
    checkAppRunningFn,
    readWindowObservationFn = null,
    readBackStateFn,
    onBeforeReadBackFn = null,
    onReclaimFocusFn = null,
    onAfterReadBackFn = null,
  }) {
    const actionNote = extractResultText(result)
      .replace(/^ok\s*/iu, "")
      .trim();

    if (this.postActionDelayMs > 0) {
      const tPostWait0 = nowMonotonicMs();
      await new Promise((r) => setTimeout(r, this.postActionDelayMs));
      this.actionMetrics?.recordPostActionWait(nowMonotonicMs() - tPostWait0);
    }

    const readOnce = async () => {
      const response = await readBackStateFn();
      if (response?.isError) {
        const code = [response.code, response.reason, response.structuredContent?.code]
          .find(value => isTakeoverAbortedError({ code: value }));
        if (code) throw new TakeoverAbortedError("Post-action read interrupted", { code });
      }
      return response;
    };
    let readBack = null;
    let windowObs = null;
    try {
      if (typeof onBeforeReadBackFn === "function") {
        await onBeforeReadBackFn();
      }

      const tRead0 = nowMonotonicMs();
      try {
        readBack = await readOnce();
      } finally {
        this.actionMetrics?.recordReadbackFirst(nowMonotonicMs() - tRead0);
      }
      if (readBack?.isError && typeof checkAppRunningFn === "function") {
        const stillRunning = await checkAppRunningFn();
        if (stillRunning?.running) {
          const tRetry0 = nowMonotonicMs();
          if (this.windowTransitionRetryDelayMs > 0) {
            const tRetrySleep0 = nowMonotonicMs();
            await new Promise((r) => setTimeout(r, this.windowTransitionRetryDelayMs));
            this.actionMetrics?.recordTransitionRetrySleep(nowMonotonicMs() - tRetrySleep0);
          }
          const tRetryRead0 = nowMonotonicMs();
          try {
            readBack = await readOnce();
          } finally {
            const nowDone = nowMonotonicMs();
            this.actionMetrics?.recordReadbackRetryRead(nowDone - tRetryRead0);
            this.actionMetrics?.recordTransitionRetry(nowDone - tRetry0);
          }
          if (!readBack?.isError) {
            const postRetryMeta = preAppKey ? this.registry?.getMeta(preAppKey) : null;
            const postRetrySnap = preAppKey ? this.registry?.getLatestSnapshot(preAppKey) : null;
            const retriedWid =
              Number(
                readBack?.windowId || postRetrySnap?.windowId || postRetryMeta?.windowId || 0
              ) || null;
            if (
              retriedWid &&
              preSnapshot?.windowId &&
              retriedWid !== Number(preSnapshot.windowId)
            ) {
              this.actionMetrics?.recordNativeDialogTransition();
            }
          }
        }
      }

      if (
        !readBack?.isError &&
        name === "set_value" &&
        dispatchTarget?.pid > 0 &&
        dispatchTarget?.windowId > 0 &&
        typeof readWindowObservationFn === "function"
      ) {
        windowObs = await readWindowObservationFn(dispatchTarget).catch((err) => {
          if (isTakeoverAbortedError(err)) throw err;
          return null;
        });
      }

      if (typeof onReclaimFocusFn === "function") {
        await onReclaimFocusFn();
      }
    } catch (err) {
      if (!isTakeoverAbortedError(err)) throw err;
      return this.interruptedReadBack({ result, actionRouteKey, requestedRoute, dispatchTarget }, err);
    } finally {
      if (typeof onAfterReadBackFn === "function") {
        await onAfterReadBackFn();
      }
    }

    const effectiveTarget = dispatchTarget || {
      bundleId: preSnapshot?.bundleId || this.registry.getMeta(preAppKey)?.bundleId || null,
      pid: preSnapshot?.pid || this.registry.getMeta(preAppKey)?.pid || null,
      processToken:
        preSnapshot?.processToken || this.registry.getMeta(preAppKey)?.processToken || null,
      windowId: preSnapshot?.windowId || this.registry.getMeta(preAppKey)?.windowId || null,
    };
    const queryTerm = extractReusableQueryTerm({
      toolName: name,
      cleanArgs,
      preElement,
      isSecure: Boolean(preElement?.isSecure),
    });
    const makeV1Receipt = (effect, explicitHint = "") =>
      buildActionReceipt({
        dispatch: "sent",
        effect,
        route: actionRouteKey,
        requestedRoute,
        deliveryScope: result?.deliveryScope,
        target: effectiveTarget,
        hint: explicitHint,
        queryTerm,
      });

    if (readBack?.isError) {
      const errReceipt = makeV1Receipt("unconfirmed");
      return {
        result: attachDeliveryReceipt(result, errReceipt),
        deliveryStatus: toLegacyDeliveryStatus(errReceipt),
        verified: false,
        actionRouteKey,
        requestedRoute,
        deliveryReceipt: toLegacyDeliveryReceipt(errReceipt),
        structuredContent: errReceipt,
      };
    }

    const postSnapshot = this.registry.getLatestSnapshot(preAppKey);
    const readBackImg = extractResultImage(readBack);
    const postFrameDigest = readBackImg?.data
      ? computeFrameDigest(Buffer.from(readBackImg.data, "base64"))
      : null;
    const frameChanged = Boolean(
      preFrameDigest && postFrameDigest && preFrameDigest !== postFrameDigest
    );

    let effectStatus = "unconfirmed";
    let verificationNote = "";
    if (name === "set_value") {
      let postEl = null;
      let resolvedFromObs = false;
      if (windowObs && Array.isArray(windowObs.elements)) {
        const obsEval = evaluateWindowObservationCompleteness(windowObs, effectiveTarget);
        this.actionMetrics?.recordRendererCoverage(obsEval);
        const obsTargetMatch =
          obsEval.observation.sourceTrusted &&
          obsEval.observation.target.windowId === effectiveTarget.windowId &&
          !obsEval.observation.incompleteReasons.includes("process_changed") &&
          !obsEval.observation.incompleteReasons.includes("window_mismatch");
        if (obsTargetMatch) {
          let obsMatch = null;
          if (preElement?.identifier) {
            const byId = obsEval.observation.elements.filter(
              (el) =>
                el.identifier === preElement.identifier &&
                (!preElement.role || el.role === preElement.role)
            );
            if (byId.length === 1) obsMatch = byId[0];
          }
          if (!obsMatch && preElement?.title) {
            const byTitle = obsEval.observation.elements.filter(
              (el) =>
                el.title === preElement.title &&
                (!preElement.role || el.role === preElement.role)
            );
            if (byTitle.length === 1) obsMatch = byTitle[0];
          }
          if (obsMatch) {
            resolvedFromObs = true;
            postEl = {
              role: obsMatch.role,
              isSecure: Boolean(obsMatch.redacted),
              valueText: typeof obsMatch.value === "string" ? obsMatch.value : null,
              rawText: typeof obsMatch.value === "string" ? `Value: "${obsMatch.value}"` : null,
            };
          }
        }
      }

      if (!resolvedFromObs) {
        const sameWindowSnapshot =
          postSnapshot &&
          (!preSnapshot || postSnapshot.id !== preSnapshot.id) &&
          (!effectiveTarget?.windowId ||
            !postSnapshot.windowId ||
            Number(postSnapshot.windowId) === Number(effectiveTarget.windowId)) &&
          (!effectiveTarget?.processToken ||
            !postSnapshot.processToken ||
            postSnapshot.processToken === effectiveTarget.processToken)
            ? postSnapshot
            : null;
        postEl =
          parsedRef?.hasElementRef &&
          Number(parsedRef.rawIndex) < 1_000_000 &&
          sameWindowSnapshot?.elements?.get(parsedRef.rawIndex)
            ? sameWindowSnapshot.elements.get(parsedRef.rawIndex)
            : null;
        if (postEl && preElement?.role && postEl.role !== preElement.role) {
          postEl = null;
        }
        if (!postEl && preElement?.identifier && sameWindowSnapshot?.elements instanceof Map) {
          const idMatches = Array.from(sameWindowSnapshot.elements.values()).filter(
            (el) =>
              el?.identifier === preElement.identifier &&
              (!preElement.role || el.role === preElement.role)
          );
          if (idMatches.length === 1) {
            postEl = idMatches[0];
          }
        }
      }

      const check = verifySetValueObservation({
        expectedValue: cleanArgs.value,
        postElement: postEl,
        preElement,
        readBackText: extractResultText(readBack),
        isSecure: Boolean(preElement?.isSecure || postEl?.isSecure),
      });
      if (check.redacted) {
        if (directDeliveryVerified) {
          effectStatus = "verified";
        }
        verificationNote = check.note || "Secure field write completed [value redacted]";
      } else if (check.verified === true || (check.verified === null && directDeliveryVerified)) {
        effectStatus = "verified";
      } else if (check.verified === false) {
        verificationNote = `set_value readback still observed '${String(check.observed || "").slice(0, 40)}'`;
      }
    } else if (
      name === "type_text" &&
      isTerminalBundleId(this.registry.getMeta(preAppKey)?.bundleId || preSnapshot?.bundleId || preAppKey)
    ) {
      if (frameChanged) {
        verificationNote = "terminal key dispatch (unconfirmed)";
      }
    } else if (directDeliveryVerified) {
      effectStatus = "verified";
    } else if (frameChanged) {
      verificationNote = "visual frame changed (unverified)";
    }

    const v1Receipt = makeV1Receipt(effectStatus);
    const deliveryStatus = toLegacyDeliveryStatus(v1Receipt);
    const verified = effectStatus === "verified";
    const requestedNote =
      requestedRoute && requestedRoute !== actionRouteKey
        ? ` | Requested: ${requestedRoute}`
        : "";
    const deliveryFooter = `[Delivery: ${deliveryStatus} | Route: ${actionRouteKey}${verificationNote ? ` | ${verificationNote}` : ""}${requestedNote}]`;
    const mergedResult =
      actionNote && Array.isArray(readBack.content)
        ? {
            ...readBack,
            content: [{ type: "text", text: actionNote }, ...readBack.content],
          }
        : readBack;
    const deliveryReceipt = toLegacyDeliveryReceipt(v1Receipt);

    return {
      result: attachDeliveryReceipt(appendResultFooter(mergedResult, deliveryFooter), v1Receipt),
      deliveryStatus,
      verified,
      actionRouteKey,
      requestedRoute,
      deliveryReceipt,
      structuredContent: v1Receipt,
    };
  }

  async #isJxaPostTrusted() {
    return resolveJxaPostTrust({
      axBridge: this.axBridge,
      hasCustomWindowTransport:
        this.windowClickFn !== tryWindowPostClick ||
        this.windowKeyFn !== tryWindowKey ||
        this.windowTextFn !== tryWindowText ||
        this.windowScrollFn !== tryWindowScroll,
    });
  }

  async #resolveLiveWindowObs(pid, { liveWindowObs = null, windowTitle = "" } = {}) {
    if (liveWindowObs) return liveWindowObs;
    return resolveFocusedWindowObservation({
      pid,
      windowTitle,
      desktopHelperClient: this.desktopHelperClient,
      axBridge: this.axBridge,
      allowListWindowsFallback: true,
    });
  }

  async executeActScroll({
    app,
    pid,
    meta,
    snapshotId = null,
    direction = "down",
    pages = 0.7,
    windowId = null,
    localPoint = null,
    liveWindowObs = null,
    timeoutMs = null,
    operation = null,
  } = {}) {
    const aliases = app ? this.registry.aliasesFor(app, meta) : [];
    const wid =
      Number(windowId) > 0
        ? Number(windowId)
        : meta?.tinyWindowOverride?.wid || meta?.windowId || null;
    const routeScope = this.#resolveRouteScope(meta, { windowId: wid });
    const isPinnedWin = Number(windowId) > 0;
    const prepareScrollGate = () =>
      this.#prepareLocalSecurityBeforeWrite(
        {
          routeKind: "scroll",
          pid,
          windowId: wid || null,
          requiresForegroundFocus: false,
        },
        operation
      );
    const scrollGateFail = (routeMethod, errorResult) => ({
      delivered: false,
      fatal: true,
      code: errorResult.code,
      deliveryState: errorResult.deliveryState || "not_sent",
      route: formatDeliveryRoute("scroll", routeMethod),
      reason: errorResult.reason,
      securityPrompt: errorResult.securityPrompt,
      _promptRefusalRecorded: Boolean(errorResult._promptRefusalRecorded),
    });
    const unknownScrollResult = (routeMethod, reason) => ({
      delivered: false,
      outcomeUnknown: true,
      code: "WRITE_OUTCOME_UNKNOWN",
      deliveryState: "sent_unknown",
      fatal: true,
      reason: reason || "write_outcome_unknown",
      route: formatDeliveryRoute("scroll", routeMethod),
    });
    let lastReason = null;

    if (
      !isPinnedWin &&
      pid > 0 &&
      typeof this.axScrollFallbackFn === "function" &&
      !this.focusPolicyGuard.isMethodBlocked(aliases, "scroll", "ax_scrollbar", { routeScope })
    ) {
      const axGate = await prepareScrollGate();
      if (!axGate.ok) {
        return scrollGateFail("ax_scrollbar", axGate.errorResult);
      }
      const axBeforeWrite = axGate.beforeWriteCheck;
      const axRes = await this.#runTrackedActWrite(
        operation,
        "scroll:ax_scrollbar",
        () => {
          axBeforeWrite();
          return this.axScrollFallbackFn(pid, null, direction, pages, {
            axBridge: this.axBridge,
            snapshotId,
            elementIndex: "0",
            wid: windowId,
            requiredWindowId: isPinnedWin && windowId > 0 ? windowId : null,
            beforeWriteCheck: axBeforeWrite,
          });
        }
      ).catch((err) => {
        this.#rethrowIfAborted(err);
        if (this.#isSecurityPromptFailure(err)) {
          return this.#formatSecurityPromptError(err);
        }
        return null;
      });
      if (axRes?.delivered && axRes?.verified) {
        return { delivered: true, route: formatDeliveryRoute("scroll", "ax_scrollbar") };
      }
      if (this.#isSecurityPromptFailure(axRes)) {
        if (isWriteOutcomeUnknown(axRes)) {
          return unknownScrollResult("ax_scrollbar", axRes?.reason);
        }
        return {
          delivered: false,
          fatal: true,
          code: axRes.code,
          deliveryState: "not_sent",
          route: formatDeliveryRoute("scroll", "ax_scrollbar"),
          reason: axRes.reason || axRes.code,
          securityPrompt: axRes.securityPrompt,
          _promptRefusalRecorded: Boolean(axRes._promptRefusalRecorded),
        };
      }
      if (isWriteOutcomeUnknown(axRes)) {
        return unknownScrollResult("ax_scrollbar", axRes?.reason);
      }
      if (axRes?.reason) lastReason = axRes.reason;
    }

    const jxaTrusted = await this.#isJxaPostTrusted();
    if (jxaTrusted && pid > 0 && typeof this.windowScrollFn === "function") {
      const effectiveLiveObs = await this.#resolveLiveWindowObs(pid, {
        liveWindowObs,
        windowTitle: meta?.windowTitle || "",
      });
      const scrollProof = evaluateScreenshotMetaProof(meta, {
        pid,
        expectedPeerInstanceId: this.actionPeer?.agentInstanceId || null,
        callerExplicitWindowId: isPinnedWin ? windowId : null,
        targetWindowId: wid,
        liveWindowObs: effectiveLiveObs,
        requireSingleWindow: true,
      });
      const allowAppPostFallback =
        !isPinnedWin &&
        scrollProof.proven &&
        !this.focusPolicyGuard.isMethodBlocked(aliases, "scroll", "app_post_scroll", { routeScope }) &&
        !this.focusPolicyGuard.isMethodBlocked(aliases, "click", "app_post", { routeScope });
      const winBounds =
        meta?.windowBounds || meta?.tinyWindowOverride?.bounds || null;
      const winScrollGate = await prepareScrollGate();
      if (!winScrollGate.ok) {
        return scrollGateFail("window_post_scroll", winScrollGate.errorResult);
      }
      const winBeforeWrite = winScrollGate.beforeWriteCheck;
      const winRes = await this.#runTrackedActWrite(
        operation,
        "scroll:window_post_scroll",
        () => {
          winBeforeWrite();
          return this.windowScrollFn(pid, {
            axBridge: this.axBridge,
            direction,
            pages,
            wid,
            requiredWindowId: isPinnedWin && windowId > 0 ? windowId : null,
            expectedProcessToken: meta?.processToken || null,
            windowBounds: winBounds
              ? {
                  x: winBounds.x ?? 0,
                  y: winBounds.y ?? 0,
                  width: winBounds.w ?? winBounds.width,
                  height: winBounds.h ?? winBounds.height,
                }
              : null,
            windowTitle: meta?.windowTitle || "",
            localPoint,
            allowAppPostFallback,
            syntheticTag: this.takeoverController?.syntheticEventTag || 0,
            beforeWriteCheck: winBeforeWrite,
          });
        }
      ).catch((err) => {
        this.#rethrowIfAborted(err);
        if (this.#isSecurityPromptFailure(err)) {
          return this.#formatSecurityPromptError(err);
        }
        return null;
      });
      if (winRes?.delivered) {
        return {
          delivered: true,
          route: formatDeliveryRoute("scroll", winRes.method || "window_post_scroll"),
        };
      }
      if (this.#isSecurityPromptFailure(winRes)) {
        if (isWriteOutcomeUnknown(winRes)) {
          return unknownScrollResult(winRes?.method || "window_post_scroll", winRes?.reason);
        }
        return {
          delivered: false,
          fatal: true,
          code: winRes.code,
          deliveryState: "not_sent",
          route: formatDeliveryRoute("scroll", winRes?.method || "window_post_scroll"),
          reason: winRes.reason || winRes.code,
          securityPrompt: winRes.securityPrompt,
          _promptRefusalRecorded: Boolean(winRes._promptRefusalRecorded),
        };
      }
      if (isWriteOutcomeUnknown(winRes)) {
        return unknownScrollResult(winRes?.method || "window_post_scroll", winRes?.reason);
      }
      if (winRes?.reason) lastReason = winRes.reason;
    }

    if (
      !isPinnedWin &&
      !this.focusPolicyGuard.hasPriorStealForScope(
        aliases,
        ["scroll:native", "click:sky_click"],
        routeScope
      )
    ) {
      const peerBaseCheck = () => this.#beforeWrite(operation, false);
      const callTimeout = Number(timeoutMs) > 0 ? Math.max(50, Math.min(8000, timeoutMs)) : undefined;
      const scrollArgs = { app, direction, pages };
      const scrollGate = this.#buildPeerPromptGateOptions(
        "scroll",
        scrollArgs,
        { preMeta: meta, requiredWindowId: wid > 0 ? wid : null },
        peerBaseCheck
      );
      const nativeRes = await this.#runTrackedActWrite(
        operation,
        "scroll:native",
        () => {
          peerBaseCheck();
          return this.actionPeer.callTool("scroll", scrollArgs, callTimeout, {
            prepareDispatch: scrollGate.prepareDispatch,
            beforeWriteCheck: scrollGate.beforeWriteCheck,
          });
        }
      ).catch((err) => {
        this.#rethrowIfAborted(err);
        if (this.#isSecurityPromptFailure(err)) {
          return this.#formatSecurityPromptError(err);
        }
        return null;
      });
      if (this.#isSecurityPromptFailure(nativeRes)) {
        if (isWriteOutcomeUnknown(nativeRes)) {
          return unknownScrollResult("native", nativeRes?.reason);
        }
        return {
          delivered: false,
          fatal: true,
          code: nativeRes.code,
          deliveryState: "not_sent",
          route: formatDeliveryRoute("scroll", "native"),
          reason: nativeRes.reason || nativeRes.code,
          securityPrompt: nativeRes.securityPrompt,
          _promptRefusalRecorded: Boolean(nativeRes._promptRefusalRecorded),
        };
      }
      if (nativeRes && !nativeRes.isError) {
        return { delivered: true, route: formatDeliveryRoute("scroll", "native") };
      }
      if (isWriteOutcomeUnknown(nativeRes)) {
        return unknownScrollResult("native", nativeRes?.reason);
      }
    }

    return {
      delivered: false,
      route: null,
      reason: lastReason || (isPinnedWin && !jxaTrusted ? "jxa_accessibility_untrusted" : "scroll_unavailable"),
    };
  }

  async executeActClick({
    app,
    pid,
    meta,
    snapshotId = null,
    match,
    elementMeta = null,
    resolvedTarget = null,
    explicitWindowId = null,
    targetWindowId = null,
    queryPeerInstanceId = null,
    windowTitle = "",
    liveWindowObs = null,
    mouseButton = "left",
    clickCount = 1,
    signal = null,
    remainingBudgetMs = null,
    operation = null,
  } = {}) {
    const aliases = app ? this.registry.aliasesFor(app, meta) : [];
    const rawBounds = normalizeElementBounds(match?.bounds || match?.frame);
    const initialLocalPoint = rawBounds
      ? { x: rawBounds.x + rawBounds.w / 2, y: rawBounds.y + rawBounds.h / 2 }
      : null;

    // Logical window size only from genuine logical geometry — never encoded pixels (`actionFrameWidth`/`Height`)
    const logicalWinBounds =
      normalizeElementBounds(resolvedTarget?.windowBounds) ||
      normalizeElementBounds(meta?.windowBounds) ||
      normalizeElementBounds(meta?.tinyWindowOverride?.bounds) ||
      null;
    const windowSize = logicalWinBounds
      ? { width: logicalWinBounds.w, height: logicalWinBounds.h }
      : null;
    const windowClipBox = windowSize ? { x: 0, y: 0, w: windowSize.width, h: windowSize.height } : null;

    const cardBounds = normalizeElementBounds(resolvedTarget?.localBounds);
    const targetBoxForClip = cardBounds || rawBounds;
    const clippedCenter = targetBoxForClip
      ? clipBoxIntersectionCenter(targetBoxForClip, windowClipBox, {
          requireOverlap: Boolean(windowClipBox),
        })
      : null;
    const effectiveWid =
      Number(explicitWindowId) > 0
        ? Number(explicitWindowId)
        : Number(targetWindowId) > 0
          ? Number(targetWindowId)
          : resolvedTarget?.wid || meta?.tinyWindowOverride?.wid || meta?.windowId || null;
    const routeScope = this.#resolveRouteScope(meta, { windowId: effectiveWid });

    if (targetBoxForClip && windowClipBox && !clippedCenter) {
      return {
        delivered: false,
        clicksSent: 0,
        aborted: false,
        routeKey: null,
        routeScope,
        failureReason: "target_offscreen",
      };
    }

    const finalLocalPoint =
      clippedCenter ||
      (resolvedTarget?.centerLocalPoint &&
      Number.isFinite(Number(resolvedTarget.centerLocalPoint.x)) &&
      Number.isFinite(Number(resolvedTarget.centerLocalPoint.y))
        ? { x: Number(resolvedTarget.centerLocalPoint.x), y: Number(resolvedTarget.centerLocalPoint.y) }
        : null) ||
      initialLocalPoint;

    if (
      finalLocalPoint &&
      windowClipBox &&
      (finalLocalPoint.x < windowClipBox.x ||
        finalLocalPoint.x > windowClipBox.x + windowClipBox.w ||
        finalLocalPoint.y < windowClipBox.y ||
        finalLocalPoint.y > windowClipBox.y + windowClipBox.h)
    ) {
      return {
        delivered: false,
        clicksSent: 0,
        aborted: false,
        routeKey: null,
        routeScope,
        failureReason: "target_offscreen",
      };
    }

    const effectiveLiveObs = await this.#resolveLiveWindowObs(pid, {
      liveWindowObs,
      windowTitle: windowTitle || meta?.windowTitle || "",
    });
    const auth = authorizeActionScreenshotCoords(meta, {
      pid,
      callerExplicitWindowId: explicitWindowId,
      targetWindowId: effectiveWid,
      windowSize,
      localPoint: finalLocalPoint,
      actionPeerInstanceId: this.actionPeer?.agentInstanceId || null,
      liveWindowObs: effectiveLiveObs,
    });
    const singleWindowOk = Boolean(auth.sameWindowProven && isSingleWindowProven(auth));

    const isPinnedWin = Number(explicitWindowId || targetWindowId) > 0;
    const elemMeta =
      elementMeta || (match?.index !== undefined ? meta?.elements?.get(String(match.index)) || null : null);
    const jxaTrusted = await this.#isJxaPostTrusted();
    const skipActSkyClick = isPinnedWin;
    const actMethods =
      typeof this.focusPolicyGuard.planActClick === "function"
        ? this.focusPolicyGuard.planActClick(
            {
              mouse_button: mouseButton,
              click_count: clickCount,
              hasAxPress: resolvedTarget?.hasAxPress === true,
            },
            aliases,
            { routeScope, windowPostAvailable: jxaTrusted, skipSkyClick: skipActSkyClick }
          )
        : this.focusPolicyGuard.planClick(
            { click_method: "auto", mouse_button: mouseButton, click_count: clickCount },
            aliases,
            { routeScope, windowPostAvailable: jxaTrusted, skipSkyClick: skipActSkyClick }
          );
    const allowWindowPost = !this.focusPolicyGuard.isMethodBlocked(aliases, "click", "window_post", {
      routeScope,
    });
    const allowAppPostFallback =
      !isPinnedWin &&
      singleWindowOk &&
      !this.focusPolicyGuard.isMethodBlocked(aliases, "click", "app_post", { routeScope });

    let failureReason = null;
    const prepareClickGate = () =>
      this.#prepareLocalSecurityBeforeWrite(
        {
          routeKind: "click",
          pid,
          windowId: effectiveWid || null,
          pointPt:
            logicalWinBounds && finalLocalPoint
              ? { x: logicalWinBounds.x + finalLocalPoint.x, y: logicalWinBounds.y + finalLocalPoint.y }
              : null,
          requiresForegroundFocus: false,
        },
        operation
      );
    const clickGateFail = (routeMethod, errorResult) => ({
      delivered: false,
      clicksSent: 0,
      aborted: false,
      code: errorResult.code,
      deliveryState: errorResult.deliveryState || "not_sent",
      fatal: true,
      routeKey: formatDeliveryRoute("click", routeMethod),
      routeScope,
      failureReason: errorResult.reason,
      securityPrompt: errorResult.securityPrompt,
      _promptRefusalRecorded: Boolean(errorResult._promptRefusalRecorded),
    });

    if (
      actMethods.includes("accessibility") &&
      jxaTrusted &&
      pid > 0 &&
      typeof this.axBridge?.pressActionTarget === "function"
    ) {
      if (signal?.aborted) {
        return { delivered: false, clicksSent: 0, aborted: true, routeKey: null, routeScope, failureReason: "cancelled" };
      }
      const pressGate = await prepareClickGate();
      if (!pressGate.ok) {
        return clickGateFail("accessibility", pressGate.errorResult);
      }
      const pressBeforeWrite = pressGate.beforeWriteCheck;
      const pressRes = await this.#runTrackedActWrite(
        operation,
        "click:accessibility",
        () => {
          pressBeforeWrite();
          return this.axBridge.pressActionTarget(pid, {
            pressTargetId: resolvedTarget?.pressTargetId || null,
            snapshotId,
            elementIndex: match?.index !== undefined ? String(match.index) : null,
            elementMeta: elemMeta,
            localPoint: finalLocalPoint,
            wid: effectiveWid,
            requiredWindowId: isPinnedWin && effectiveWid > 0 ? effectiveWid : null,
            windowTitle: windowTitle || meta?.windowTitle || "",
            windowBounds: logicalWinBounds
              ? {
                  x: logicalWinBounds.x,
                  y: logicalWinBounds.y,
                  width: logicalWinBounds.w,
                  height: logicalWinBounds.h,
                }
              : null,
            beforeWriteCheck: pressBeforeWrite,
          });
        }
      ).catch((err) => {
        this.#rethrowIfAborted(err);
        if (this.#isSecurityPromptFailure(err)) {
          return this.#formatSecurityPromptError(err);
        }
        return { delivered: false, reason: err?.message || "ax_press_error" };
      });
      if (pressRes?.delivered) {
        return {
          delivered: true,
          clicksSent: 1,
          aborted: false,
          routeKey: formatDeliveryRoute("click", "accessibility"),
          routeScope,
          failureReason: null,
          localPoint: finalLocalPoint,
        };
      }
      failureReason = pressRes?.reason || "ax_press_unavailable";
      if (isWriteOutcomeUnknown(pressRes)) {
        return {
          delivered: false,
          clicksSent: 1,
          aborted: false,
          code: "WRITE_OUTCOME_UNKNOWN",
          deliveryState: "sent_unknown",
          fatal: true,
          routeKey: formatDeliveryRoute("click", "accessibility"),
          routeScope,
          failureReason: pressRes?.reason || "write_outcome_unknown",
        };
      }
      if (this.#isSecurityPromptFailure(pressRes)) {
        return {
          delivered: false,
          clicksSent: 0,
          aborted: false,
          code: pressRes.code,
          deliveryState: "not_sent",
          fatal: true,
          routeKey: formatDeliveryRoute("click", "accessibility"),
          routeScope,
          failureReason: pressRes.reason || pressRes.code,
          securityPrompt: pressRes.securityPrompt,
          _promptRefusalRecorded: Boolean(pressRes._promptRefusalRecorded),
        };
      }
      if (
        pressRes?.reason === "window_resized" ||
        pressRes?.reason === "out_of_bounds" ||
        pressRes?.reason === "element_window_mismatch" ||
        /^(?:element|window)_(?:destroyed|mutated|hidden|moved|changed)_in_background$|^modal_sheet_appeared$/u.test(
          String(pressRes?.reason || "")
        )
      ) {
        return { delivered: false, clicksSent: 0, aborted: false, routeKey: null, routeScope, failureReason };
      }
    }

    if (
      jxaTrusted &&
      allowWindowPost &&
      pid > 0 &&
      typeof this.windowClickFn === "function" &&
      finalLocalPoint
    ) {
      if (signal?.aborted) {
        return { delivered: false, clicksSent: 0, aborted: true, routeKey: null, routeScope, failureReason: "cancelled" };
      }
      const winPostGate = await prepareClickGate();
      if (!winPostGate.ok) {
        return clickGateFail("window_post", winPostGate.errorResult);
      }
      const winBeforeWrite = winPostGate.beforeWriteCheck;
      const winRes = await this.#runTrackedActWrite(
        operation,
        "click:window_post",
        () => {
          winBeforeWrite();
          return this.windowClickFn(pid, {
            axBridge: this.axBridge,
            snapshotId,
            elementIndex: match?.index !== undefined ? String(match.index) : null,
            elementMeta: elemMeta,
            localPoint: finalLocalPoint,
            expectedWindowSize: windowSize,
            windowTitle: windowTitle || meta?.windowTitle || "",
            wid: effectiveWid,
            requiredWindowId: isPinnedWin && effectiveWid > 0 ? effectiveWid : null,
            expectedProcessToken: meta?.processToken || null,
            windowBounds: logicalWinBounds
              ? {
                  x: logicalWinBounds.x,
                  y: logicalWinBounds.y,
                  width: logicalWinBounds.w,
                  height: logicalWinBounds.h,
                }
              : null,
            button: mouseButton,
            clickCount,
            allowAppPostFallback,
            syntheticTag: this.takeoverController?.syntheticEventTag || 0,
            beforeWriteCheck: winBeforeWrite,
          });
        }
      ).catch((err) => {
        this.#rethrowIfAborted(err);
        if (this.#isSecurityPromptFailure(err)) {
          return this.#formatSecurityPromptError(err);
        }
        return { delivered: false, reason: err?.message || "window_click_error" };
      });

      if (winRes?.delivered) {
        return {
          delivered: true,
          clicksSent: 1,
          aborted: false,
          routeKey: formatDeliveryRoute("click", winRes.method || "window_post"),
          routeScope,
          failureReason: null,
          localPoint: finalLocalPoint,
        };
      }
      failureReason = winRes?.reason || "window_post_unavailable";
      if (this.#isSecurityPromptFailure(winRes)) {
        return {
          delivered: false,
          clicksSent: isWriteOutcomeUnknown(winRes) ? 1 : 0,
          aborted: false,
          code: winRes.code,
          deliveryState: isWriteOutcomeUnknown(winRes) ? "sent_unknown" : "not_sent",
          fatal: true,
          routeKey: formatDeliveryRoute("click", "window_post"),
          routeScope,
          failureReason: winRes.reason || winRes.code,
          securityPrompt: winRes.securityPrompt,
          _promptRefusalRecorded: Boolean(winRes._promptRefusalRecorded),
        };
      }
      if (isWriteOutcomeUnknown(winRes)) {
        return {
          delivered: false,
          clicksSent: 1,
          aborted: false,
          code: "WRITE_OUTCOME_UNKNOWN",
          deliveryState: "sent_unknown",
          fatal: true,
          routeKey: formatDeliveryRoute("click", "window_post"),
          routeScope,
          failureReason: winRes?.reason || "write_outcome_unknown",
        };
      }
      if (
        winRes?.reason === "window_resized" ||
        winRes?.reason === "out_of_bounds" ||
        winRes?.reason === "element_window_mismatch" ||
        /^(?:element|window)_(?:destroyed|mutated|hidden|moved|changed)_in_background$|^modal_sheet_appeared$/u.test(
          String(winRes?.reason || "")
        )
      ) {
        return { delivered: false, clicksSent: 0, aborted: false, routeKey: null, routeScope, failureReason };
      }
    }

    if (signal?.aborted) {
      return { delivered: false, clicksSent: 0, aborted: true, routeKey: null, routeScope, failureReason: "cancelled" };
    }

    const ocuMethods = isPinnedWin ? [] : actMethods.filter((m) => m === "sky_click" || m === "app_post");
    for (const ocuMethod of ocuMethods) {
      const built = buildActNativeClickArgs({
        app,
        clickMethod: ocuMethod,
        match,
        resolvedTarget,
        meta,
        auth,
        callerExplicitWindowId: explicitWindowId,
        queryPeerInstanceId,
        jxaTrusted,
        mouseButton,
        clickCount,
      });

      if (built?.clickArgs) {
        if (!isValidOutboundDeliveryMode(built.clickArgs.click_method, { kind: "click" })) {
          return {
            delivered: false,
            clicksSent: 0,
            aborted: false,
            code: "UNSUPPORTED_DELIVERY_MODE",
            deliveryState: "not_sent",
            fatal: true,
            routeKey: null,
            routeScope,
            failureReason: "unsupported_delivery_mode",
          };
        }
        if (signal?.aborted) {
          return { delivered: false, clicksSent: 0, aborted: true, routeKey: null, routeScope, failureReason: "cancelled" };
        }
        const peerBaseCheck = () => this.#beforeWrite(operation, false);
        peerBaseCheck();
        const candidateRoute = formatDeliveryRoute("click", ocuMethod);
        const callTimeout =
          Number(remainingBudgetMs) > 0 ? Math.max(50, Math.min(8000, remainingBudgetMs)) : undefined;
        let stalePeerErr = null;
        let securityPromptErr = null;
        const clickGate = this.#buildPeerPromptGateOptions(
          "click",
          built.clickArgs,
          { preMeta: meta, requiredWindowId: effectiveWid > 0 ? effectiveWid : null },
          peerBaseCheck
        );
        const nativeClick = await this.#trackWrite(
          operation,
          this.actionPeer.callTool("click", built.clickArgs, callTimeout, {
            prepareDispatch: clickGate.prepareDispatch,
            beforeWriteCheck: clickGate.beforeWriteCheck,
            expectedAgentInstanceId: built.expectedAgentInstanceId,
          }),
          candidateRoute
        ).catch((err) => {
          this.#rethrowIfAborted(err);
          if (this.#isSecurityPromptFailure(err)) {
            securityPromptErr = err;
            return null;
          }
          if (err?.code === "STALE_PEER_GENERATION") {
            stalePeerErr = err;
            return null;
          }
          return null;
        });
        if (securityPromptErr) {
          return {
            delivered: false,
            clicksSent: securityPromptErr.deliveryState === "sent_unknown" ? 1 : 0,
            aborted: false,
            code: securityPromptErr.code,
            deliveryState: securityPromptErr.deliveryState || "not_sent",
            fatal: true,
            routeKey: candidateRoute,
            routeScope,
            failureReason: securityPromptErr.securityPrompt?.reason || securityPromptErr.code,
            securityPrompt: securityPromptErr.securityPrompt,
          };
        }
        if (stalePeerErr) {
          return {
            delivered: false,
            clicksSent: 0,
            aborted: false,
            routeKey: null,
            routeScope,
            failureReason: "stale_peer_generation",
          };
        }
        if (nativeClick && !nativeClick.isError) {
          return {
            delivered: true,
            clicksSent: 1,
            aborted: false,
            routeKey: candidateRoute,
            routeScope,
            failureReason: null,
            localPoint: finalLocalPoint,
          };
        }
        const isUnknown = isWriteOutcomeUnknown(nativeClick);
        return {
          delivered: false,
          clicksSent: isUnknown ? 1 : nativeClick?.deliveryState === "not_sent" ? 0 : 1,
          aborted: false,
          ...(isUnknown
            ? { code: "WRITE_OUTCOME_UNKNOWN", deliveryState: "sent_unknown", fatal: true }
            : nativeClick?.deliveryState
              ? { deliveryState: nativeClick.deliveryState }
              : {}),
          routeKey: candidateRoute,
          routeScope,
          failureReason: extractResultText(nativeClick) || failureReason || `${ocuMethod}_failed`,
        };
      }
    }

    return {
      delivered: false,
      clicksSent: 0,
      aborted: false,
      routeKey: null,
      routeScope,
      failureReason: !jxaTrusted
        ? failureReason || "click_route_blocked (jxa_accessibility_untrusted)"
        : failureReason || "click_route_blocked",
    };
  }

  /**
   * Native menu narrow interface (`invoke_menu` v1): strictly single live AXPress
   * against the focused window's `AXMenuBar` under security-prompt & identity guards.
   */
  async executeInvokeMenu(
    rawArgs = {},
    {
      operation = null,
      pid = null,
      bundleId = null,
      processToken = null,
    } = {}
  ) {
    const validated = validateInvokeMenuArgs(rawArgs);
    if (!validated.ok) {
      const receipt = buildActionReceipt({
        dispatch: "not_sent",
        effect: "not_checked",
        code: "INVALID_ARGS",
        route: "invoke_menu",
      });
      return attachDeliveryReceipt(
        {
          isError: true,
          deliveryState: "not_sent",
          fatal: true,
          code: "INVALID_ARGS",
          reason: "invalid_args",
          content: [{ type: "text", text: `[INVALID_ARGS] ${validated.message}` }],
        },
        receipt
      );
    }

    const { app, window_id: windowId, path } = validated.value;
    const curMeta = this.registry?.getMeta(app) || null;
    const resolvedPid = Number(pid || curMeta?.pid || 0);
    const resolvedBundleId = bundleId || curMeta?.bundleId || (app.includes(".") ? app : null);
    const resolvedToken = processToken || curMeta?.processToken || null;
    const target = {
      bundleId: resolvedBundleId,
      pid: resolvedPid > 0 ? resolvedPid : null,
      processToken: resolvedToken,
      windowId,
    };

    recordDispatchAttemptWithCoverage(this.actionMetrics, {
      target,
      hasLiveStreamForTarget: this.hasLiveStreamForTarget,
    });

    const makeMenuReceipt = (dispatch, effect, code) =>
      buildActionReceipt({
        dispatch,
        effect,
        code,
        route: "invoke_menu:ax_press",
        requestedRoute: "invoke_menu:ax_press",
        deliveryScope: "window",
        target,
      });

    const failNotSent = (code, reason, message, extra = {}) => {
      const receipt = makeMenuReceipt("not_sent", "not_checked", code);
      return attachDeliveryReceipt(
        {
          isError: true,
          deliveryState: "not_sent",
          fatal: true,
          code,
          reason,
          ...(extra.securityPrompt ? { securityPrompt: extra.securityPrompt } : {}),
          content: [{ type: "text", text: `[${code}] ${message}` }],
        },
        receipt
      );
    };

    if (!(resolvedPid > 0) || !resolvedToken) {
      return failNotSent(
        "MENU_CONTEXT_UNPROVEN",
        "process_identity_missing",
        `Target app '${app}' identity (PID/processToken) could not be proven for invoke_menu.`
      );
    }

    if (operation?.isAi) {
      this.#beforeWrite(operation, false);
    }

    if (!this.axBridge || this.axBridge.enabled === false || typeof this.axBridge.invokeMenu !== "function") {
      return failNotSent(
        "MENU_CONTEXT_UNPROVEN",
        "ax_bridge_unavailable",
        "Native AX bridge is unavailable for invoke_menu."
      );
    }

    if (typeof this.axBridge.checkPermissions === "function") {
      const perms = await this.axBridge.checkPermissions().catch(() => null);
      if (!perms || perms.accessibility !== true) {
        return failNotSent(
          "MENU_CONTEXT_UNPROVEN",
          "jxa_accessibility_untrusted",
          "Native menu invocation unavailable (jxa_accessibility_untrusted)."
        );
      }
    }

    const menuGate = await this.#prepareLocalSecurityBeforeWrite(
      {
        routeKind: "invoke_menu",
        pid: resolvedPid,
        windowId,
        requiresForegroundFocus: false,
      },
      operation
    );
    if (!menuGate.ok) {
      const formatted = menuGate.errorResult;
      const isUnknown = formatted.deliveryState === "sent_unknown";
      if (isUnknown) {
        this.actionMetrics?.recordDispatchUnknown();
      }
      const receipt = makeMenuReceipt(
        isUnknown ? "sent_unknown" : "not_sent",
        "not_checked",
        isUnknown ? "WRITE_OUTCOME_UNKNOWN" : formatted.code
      );
      return attachDeliveryReceipt(
        isUnknown ? appendResultFooter(formatted, formatShortReceiptFooter(receipt)) : formatted,
        receipt
      );
    }

    const beforeWriteCheck = menuGate.beforeWriteCheck;
    beforeWriteCheck();
    let bridgeRes = null;
    try {
      bridgeRes = await this.#trackWrite(
        operation,
        this.axBridge.invokeMenu(resolvedPid, {
          windowId,
          path,
          expectedProcessToken: resolvedToken,
          budgetMs: 450,
          beforeWriteCheck,
        }),
        "invoke_menu:ax_press"
      );
    } catch (err) {
      if (err?.aborted && !isWriteOutcomeUnknown(err)) {
        throw err;
      }
      if (isWriteOutcomeUnknown(err)) {
        this.actionMetrics?.recordDispatchUnknown();
        const unkReceipt = makeMenuReceipt("sent_unknown", "not_checked", "WRITE_OUTCOME_UNKNOWN");
        return attachDeliveryReceipt(
          appendResultFooter(
            normalizeUnknownOutcomeResult(
              err?.detail || err,
              `Native menu invocation outcome unknown (${err?.reason || "sent_unknown"}).`
            ),
            formatShortReceiptFooter(unkReceipt)
          ),
          unkReceipt
        );
      }
      if (this.#isSecurityPromptFailure(err)) {
        this.actionMetrics?.recordPromptRefusal();
        const formatted = this.#formatSecurityPromptError(err);
        formatted._promptRefusalRecorded = true;
        return attachDeliveryReceipt(
          formatted,
          makeMenuReceipt("not_sent", "not_checked", formatted.code)
        );
      }
      return failNotSent(
        "MENU_CONTEXT_UNPROVEN",
        err?.reason || "invoke_menu_bridge_error",
        err instanceof Error ? err.message : String(err)
      );
    }

    if (bridgeRes?.delivered) {
      const receipt = makeMenuReceipt("sent", "unconfirmed", undefined);
      const footer = `[Delivery: sent (unconfirmed) | Route: invoke_menu:ax_press]`;
      return attachDeliveryReceipt(
        appendResultFooter(
          {
            isError: false,
            content: [
              {
                type: "text",
                text: `Invoked menu path via AXPress (window #${windowId}).`,
              },
            ],
          },
          footer
        ),
        receipt
      );
    }

    if (this.#isSecurityPromptFailure(bridgeRes)) {
      this.actionMetrics?.recordPromptRefusal();
      const formatted = this.#formatSecurityPromptError(bridgeRes);
      formatted._promptRefusalRecorded = true;
      const isUnknown = formatted.deliveryState === "sent_unknown";
      if (isUnknown) {
        this.actionMetrics?.recordDispatchUnknown();
      }
      const receipt = makeMenuReceipt(
        isUnknown ? "sent_unknown" : "not_sent",
        "not_checked",
        isUnknown ? "WRITE_OUTCOME_UNKNOWN" : formatted.code
      );
      return attachDeliveryReceipt(
        isUnknown ? appendResultFooter(formatted, formatShortReceiptFooter(receipt)) : formatted,
        receipt
      );
    }

    if (isWriteOutcomeUnknown(bridgeRes)) {
      this.actionMetrics?.recordDispatchUnknown();
      const unkReceipt = makeMenuReceipt("sent_unknown", "not_checked", "WRITE_OUTCOME_UNKNOWN");
      return attachDeliveryReceipt(
        appendResultFooter(
          normalizeUnknownOutcomeResult(
            bridgeRes,
            `Native menu invocation outcome unknown (${bridgeRes?.reason || "sent_unknown"}).`
          ),
          formatShortReceiptFooter(unkReceipt)
        ),
        unkReceipt
      );
    }

    const failCode = bridgeRes?.code || "MENU_CONTEXT_UNPROVEN";
    const failReason = bridgeRes?.reason || failCode.toLowerCase();
    return failNotSent(
      failCode,
      failReason,
      `Menu invocation refused (${failCode}: ${failReason}).`
    );
  }
}
