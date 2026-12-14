const CODE_RE = /^[A-Z][A-Z0-9_]{0,63}$/u;
const MAX_CODE_LEN = 64;
const MAX_ROUTE_LEN = 96;
const MAX_BUNDLE_ID_LEN = 200;
const MAX_PROCESS_TOKEN_LEN = 96;
const MAX_HINT_LEN = 240;
const MAX_APP_LEN = 200;
const MAX_QUERY_TEXT_LEN = 256;
const MAX_PID = 2_147_483_647;
const MAX_WID = 4_294_967_295;

export const VALID_DELIVERY_SCOPES = new Set([
  "element",
  "window",
  "pid",
  "pid_proven_window",
]);

function trimBounded(value, maxLen) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed;
}

export function normalizeReceiptTarget(rawTarget) {
  if (!rawTarget || typeof rawTarget !== "object") return null;
  const bundleId = trimBounded(rawTarget.bundleId || "", MAX_BUNDLE_ID_LEN);
  const processToken = trimBounded(rawTarget.processToken || "", MAX_PROCESS_TOKEN_LEN);
  const pid = Number(rawTarget.pid);
  const windowId = Number(rawTarget.windowId ?? rawTarget.wid);
  if (
    !bundleId ||
    !processToken ||
    !Number.isSafeInteger(pid) ||
    pid < 1 ||
    pid > MAX_PID ||
    !Number.isSafeInteger(windowId) ||
    windowId < 1 ||
    windowId > MAX_WID
  ) {
    return null;
  }
  return { bundleId, pid, processToken, windowId };
}

function normalizeCode(code) {
  if (typeof code !== "string") return undefined;
  const normalized = code.trim().toUpperCase().replace(/[^A-Z0-9_]+/gu, "_").replace(/^_+|_+$/gu, "");
  if (!normalized || normalized.length > MAX_CODE_LEN || !CODE_RE.test(normalized)) {
    return undefined;
  }
  return normalized;
}

function normalizeScope(scope) {
  if (typeof scope !== "string") return undefined;
  if (VALID_DELIVERY_SCOPES.has(scope)) return scope;
  if (scope === "pid_target") return "pid";
  return undefined;
}

/**
 * Extract a non-sensitive UI query term from an action request so recovery `next_call`
 * only ever emits safe read-only navigation queries (never typed values or secrets).
 */
export function extractReusableQueryTerm({
  toolName = "",
  cleanArgs = {},
  preElement = null,
  isSecure = false,
} = {}) {
  if (isSecure || preElement?.isSecure) return "";
  let candidate = "";
  if (toolName === "act") {
    const tgt = cleanArgs?.target;
    if (typeof tgt === "string") candidate = tgt;
    else if (tgt && typeof tgt === "object") candidate = String(tgt.text || "");
  } else if (
    toolName === "click" ||
    toolName === "perform_secondary_action" ||
    toolName === "scroll" ||
    toolName === "select_text"
  ) {
    if (typeof preElement?.title === "string" && preElement.title) {
      candidate = preElement.title;
    } else if (typeof preElement?.description === "string" && preElement.description) {
      candidate = preElement.description;
    } else if (typeof preElement?.label === "string" && preElement.label) {
      candidate = preElement.label
        .replace(/,?\s*Value:\s*[\s\S]*$/iu, "")
        .replace(/^AX[A-Za-z]+\s+/u, "")
        .trim();
    }
  }
  const clean = String(candidate || "")
    .replace(/[\r\n\t]+/gu, " ")
    .trim();
  if (!clean || clean === "[redacted]" || clean.length > MAX_QUERY_TEXT_LEN) {
    return "";
  }
  return clean;
}

export function deriveSafeHintAndNextCall({
  dispatch,
  effect,
  code = undefined,
  target = null,
  queryTerm = "",
  explicitHint = "",
} = {}) {
  const isSecurityCode = typeof code === "string" && code.startsWith("SECURITY_PROMPT_");
  let hint = trimBounded(explicitHint, MAX_HINT_LEN);

  if (!hint) {
    if (dispatch === "sent_unknown") {
      hint = target
        ? `写入状态未知，请先观察原窗口(WID ${target.windowId})，勿重发原动作。`
        : "写入状态未知，请先只读观察原窗口状态，勿重发原动作。";
    } else if (isSecurityCode) {
      hint =
        code === "SECURITY_PROMPT_PROTECTED"
          ? "检测到系统安全授权弹窗，已阻断自动输入；请由用户手动处理弹窗后再继续。"
          : "无法完整核验系统安全弹窗状态，已保守阻断自动输入；请确认桌面状态后由用户处理。";
    } else if (dispatch === "not_sent") {
      hint = "动作未发送到目标窗口；请先刷新状态或修正目标后重试。";
    } else if (dispatch === "sent" && effect === "unconfirmed" &&
               (code === "PAUSED" || code === "CANCELLED" || code === "WRITE_LOCKED_UNKNOWN_AGENT")) {
      hint = "动作已发送，回读中断，效果未确认。请只读核对原窗口，勿重发原动作。";
    } else if (effect === "unconfirmed") {
      hint = target
        ? `动作已发送，未证实效果；可只读检查窗口 ${target.windowId}。`
        : "动作已发送，未证实实际效果。";
    }
  }

  let nextCall = undefined;
  const cleanTerm = trimBounded(queryTerm, MAX_QUERY_TEXT_LEN);
  if (
    !isSecurityCode &&
    target &&
    cleanTerm &&
    (dispatch === "sent_unknown" || (dispatch === "sent" && effect === "unconfirmed") || dispatch === "not_sent")
  ) {
    nextCall = {
      tool: "query",
      arguments: {
        app: trimBounded(target.bundleId, MAX_APP_LEN),
        window_id: target.windowId,
        text: cleanTerm,
        limit: 10,
        allow_launch: false,
        allow_renderer_wake: false,
      },
    };
  }

  return {
    ...(hint ? { hint: trimBounded(hint, MAX_HINT_LEN) } : {}),
    ...(nextCall ? { next_call: nextCall } : {}),
  };
}

/**
 * Build and validate a canonical `v: 1` structured receipt.
 */
export function buildActionReceipt({
  dispatch = "sent",
  effect = undefined,
  code = undefined,
  route = undefined,
  requestedRoute = undefined,
  deliveryScope = undefined,
  target = undefined,
  hint = undefined,
  queryTerm = undefined,
  next_call = undefined,
} = {}) {
  const normDispatch =
    dispatch === "not_sent" || dispatch === "sent_unknown" ? dispatch : "sent";
  let normEffect =
    effect === "verified" || effect === "unconfirmed" || effect === "not_checked"
      ? effect
      : normDispatch === "sent"
        ? "unconfirmed"
        : "not_checked";

  if (normDispatch === "not_sent" || normDispatch === "sent_unknown") {
    normEffect = "not_checked";
  }

  let normCode = normalizeCode(code);
  if (normDispatch === "sent_unknown") {
    normCode = "WRITE_OUTCOME_UNKNOWN";
  }

  const normTarget = normalizeReceiptTarget(target);
  const normRoute = trimBounded(route || "", MAX_ROUTE_LEN) || undefined;
  const normRequested = trimBounded(requestedRoute || "", MAX_ROUTE_LEN) || undefined;
  const normScope = normalizeScope(deliveryScope);

  const safeAdvice = deriveSafeHintAndNextCall({
    dispatch: normDispatch,
    effect: normEffect,
    code: normCode,
    target: normTarget,
    queryTerm: queryTerm || next_call?.arguments?.text || "",
    explicitHint: hint || "",
  });

  const out = {
    v: 1,
    dispatch: normDispatch,
    effect: normEffect,
    ...(normCode ? { code: normCode } : {}),
    ...(normRoute ? { route: normRoute } : {}),
    ...(normRequested ? { requestedRoute: normRequested } : {}),
    ...(normScope ? { deliveryScope: normScope } : {}),
    ...(normTarget ? { target: normTarget } : {}),
    safeToRetry: false,
    ...(safeAdvice.hint ? { hint: safeAdvice.hint } : {}),
    ...(safeAdvice.next_call ? { next_call: safeAdvice.next_call } : {}),
  };
  return validateActionReceipt(out);
}

export function validateActionReceipt(receipt) {
  if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) {
    throw new Error("Receipt must be an object.");
  }
  if (receipt.v !== 1) throw new Error("Receipt v must be 1.");
  if (!["not_sent", "sent", "sent_unknown"].includes(receipt.dispatch)) {
    throw new Error(`Invalid receipt.dispatch: ${String(receipt.dispatch)}`);
  }
  if (!["verified", "unconfirmed", "not_checked"].includes(receipt.effect)) {
    throw new Error(`Invalid receipt.effect: ${String(receipt.effect)}`);
  }
  if (receipt.dispatch !== "sent" && receipt.effect !== "not_checked") {
    throw new Error("not_sent/sent_unknown receipts must have effect='not_checked'.");
  }
  if (receipt.dispatch === "sent_unknown" && receipt.code !== "WRITE_OUTCOME_UNKNOWN") {
    throw new Error("sent_unknown receipts must have code='WRITE_OUTCOME_UNKNOWN'.");
  }
  if (receipt.safeToRetry !== false) {
    throw new Error("safeToRetry must always be false.");
  }
  if (receipt.code !== undefined && !CODE_RE.test(receipt.code)) {
    throw new Error(`Invalid receipt.code: ${String(receipt.code)}`);
  }
  if (receipt.next_call !== undefined) {
    const nc = receipt.next_call;
    if (
      !nc ||
      nc.tool !== "query" ||
      !nc.arguments ||
      typeof nc.arguments.app !== "string" ||
      !nc.arguments.app ||
      !Number.isSafeInteger(nc.arguments.window_id) ||
      nc.arguments.window_id < 1 ||
      typeof nc.arguments.text !== "string" ||
      !nc.arguments.text ||
      nc.arguments.allow_launch !== false ||
      nc.arguments.allow_renderer_wake !== false
    ) {
      throw new Error("Invalid read-only next_call in receipt.");
    }
  }
  return receipt;
}

export function toLegacyDeliveryStatus(receiptV1) {
  if (receiptV1.dispatch === "not_sent") return "not_sent";
  if (receiptV1.dispatch === "sent_unknown") return "sent_unknown";
  return receiptV1.effect === "verified" ? "delivered_verified" : "delivered_unverified";
}

export function toLegacyDeliveryReceipt(receiptV1) {
  return {
    delivery: toLegacyDeliveryStatus(receiptV1),
    ...(receiptV1.route ? { route: receiptV1.route, executedRoute: receiptV1.route } : {}),
    ...(receiptV1.requestedRoute ? { requestedRoute: receiptV1.requestedRoute } : {}),
    ...(receiptV1.deliveryScope ? { deliveryScope: receiptV1.deliveryScope } : {}),
    ...(receiptV1.target ? { target: receiptV1.target } : {}),
    ...(receiptV1.code ? { code: receiptV1.code } : {}),
    safeToRetry: false,
    v1: receiptV1,
  };
}

/**
 * Convert either a v1 receipt or a legacy `{ delivery, route, ... }` object into canonical v1.
 */
export function normalizeToReceiptV1(input) {
  if (!input || typeof input !== "object") {
    return buildActionReceipt({ dispatch: "sent", effect: "unconfirmed" });
  }
  if (input.v === 1 && input.dispatch) {
    return buildActionReceipt(input);
  }
  const delivery = input.delivery || input.deliveryState;
  let dispatch = "sent";
  let effect = "unconfirmed";
  if (delivery === "not_sent") {
    dispatch = "not_sent";
    effect = "not_checked";
  } else if (delivery === "sent_unknown") {
    dispatch = "sent_unknown";
    effect = "not_checked";
  } else if (delivery === "delivered_verified" || input.verified === true) {
    dispatch = "sent";
    effect = "verified";
  } else if (delivery === "delivered_unverified") {
    dispatch = "sent";
    effect = "unconfirmed";
  }
  return buildActionReceipt({
    dispatch,
    effect,
    code: input.code,
    route: input.route || input.executedRoute,
    requestedRoute: input.requestedRoute,
    deliveryScope: input.deliveryScope,
    target: input.target,
    hint: input.hint,
    queryTerm: input.queryTerm,
  });
}

export function formatShortReceiptFooter(receiptV1) {
  const r = normalizeToReceiptV1(receiptV1);
  if (r.dispatch === "sent_unknown") {
    return `[Delivery: sent_unknown | ErrorCode: WRITE_OUTCOME_UNKNOWN | 观察原窗口，勿重发${r.route ? ` | Route: ${r.route}` : ""}]`;
  }
  const legacyStatus = toLegacyDeliveryStatus(r);
  const parts = [`Delivery: ${legacyStatus}`];
  if (r.route) parts.push(`Route: ${r.route}`);
  if (r.code && r.dispatch === "not_sent") parts.push(`Code: ${r.code}`);
  if (r.requestedRoute && r.requestedRoute !== r.route) {
    parts.push(`Requested: ${r.requestedRoute}`);
  }
  return `[${parts.join(" | ")}]`;
}
