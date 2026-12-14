import { REPL_MAX_RESULT_BYTES } from "./constants.mjs";

// One schema and one transport for structured MCP and the REPL's standalone reader.
const LANGUAGE = /^[a-zA-Z]{2,8}(?:-[a-zA-Z0-9]{1,8})*$/u;
const REGION = {
  type: "object", additionalProperties: false, required: ["x", "y", "w", "h"],
  description: "Crop in logical points relative to the window's top-left, not screenshot pixels.",
  properties: {
    x: { type: "number", minimum: 0 }, y: { type: "number", minimum: 0 },
    w: { type: "number", exclusiveMinimum: 0 }, h: { type: "number", exclusiveMinimum: 0 },
  },
};
export const OCR_WINDOW_MCP_TOOL = Object.freeze({
  name: "ocr_window",
  description:
    "Read text from one already-running macOS app window with local Vision, without activation. Returns boundsPt and matches (text, confidence, windowPt, screenPt) in logical points. OCR does NOT authorize coordinate actions; read get_app_state before acting.",
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  inputSchema: {
    type: "object", additionalProperties: false, required: ["app"],
    properties: {
      app: { type: "string", minLength: 1, maxLength: 200, description: "Running app name or bundle ID." },
      text: { type: "string", maxLength: 1000, description: "Case-insensitive substring filter." },
      exact: { type: "boolean", default: false, description: "Match the whole line instead." },
      window_id: { type: "integer", minimum: 1, maximum: 0xffffffff },
      region: REGION,
      recognition_level: { type: "string", enum: ["accurate", "fast"], default: "accurate" },
      languages: {
        type: "array", minItems: 1, maxItems: 16, uniqueItems: true,
        items: { type: "string", maxLength: 64, pattern: LANGUAGE.source },
        description: "Defaults to supported languages among zh-Hans, zh-Hant, en-US. Fast may only support English from this list.",
      },
      min_confidence: { type: "number", minimum: 0, maximum: 1, default: 0.3 },
      limit: { type: "integer", minimum: 1, maximum: 200, default: 60 },
    },
  },
});

// Validate at the Broker too: direct IPC clients don't have to follow the MCP schema.
export function parseOcrArgs(args) {
  if (!args || typeof args !== "object" || Array.isArray(args) ||
      Object.keys(args).some(k => !Object.hasOwn(OCR_WINDOW_MCP_TOOL.inputSchema.properties, k))) return null;
  const { app, text, exact, window_id: windowId, region, recognition_level: level,
    languages, min_confidence: confidence, limit } = args;
  if (typeof app !== "string" || !app.trim() || app.length > 200 ||
      (text !== undefined && (typeof text !== "string" || text.length > 1000)) ||
      (exact !== undefined && typeof exact !== "boolean") ||
      (windowId !== undefined && (!Number.isInteger(windowId) || windowId < 1 || windowId > 0xffffffff)) ||
      (level !== undefined && level !== "accurate" && level !== "fast") ||
      (confidence !== undefined && (!Number.isFinite(confidence) || confidence < 0 || confidence > 1)) ||
      (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 200))) return null;
  if (languages !== undefined && (!Array.isArray(languages) || !languages.length || languages.length > 16 ||
      languages.some(l => typeof l !== "string" || l.length > 64 || !LANGUAGE.test(l)) ||
      new Set(languages.map(l => l.toLowerCase())).size !== languages.length)) return null;
  if (region !== undefined) {
    if (!region || typeof region !== "object" || Array.isArray(region) ||
        Object.keys(region).some(k => !Object.hasOwn(REGION.properties, k))) return null;
    const { x, y, w, h } = region;
    if (![x, y, w, h].every(Number.isFinite) || !Number.isFinite(x + w) || !Number.isFinite(y + h) ||
        x < 0 || y < 0 || w <= 0 || h <= 0) return null;
  }
  return {
    app: app.trim(), windowId,
    options: {
      ...(text !== undefined && { query: text }),
      ...(exact !== undefined && { exact }),
      ...(region && { regionPt: region }),
      ...(level && { recognitionLevel: level }),
      ...(languages && { languages }),
      ...(confidence !== undefined && { minConfidence: confidence }),
      ...(limit !== undefined && { limit }),
    },
  };
}

// Never echo a query, window title, native diagnostic or RPC exception.
const ERRORS = Object.freeze({
  INVALID_ARGS: "OCR 参数无效，请检查语言、区域和筛选条件。",
  HELPER_UNAVAILABLE: "本地 OCR 助手不可用。",
  VIDEO_UNAVAILABLE: "本地单窗捕获不可用。",
  LEGACY_BROKER: "当前 Broker 不支持只读 OCR。",
  BROKER_UNAVAILABLE: "无法连接本地 Broker。",
  PROCESS_TOKEN_MISMATCH: "无法确认目标进程代次，请重新读取目标。",
  APP_UNAVAILABLE: "找不到唯一的运行中目标应用。",
  WINDOW_NOT_FOUND: "找不到目标可见窗口。",
  AMBIGUOUS_WINDOW: "存在多个候选窗口，请指定 window_id。",
  SCREEN_RECORDING_NOT_GRANTED: "本地助手没有录屏权限。",
  SESSION_LOCKED: "屏幕已锁定。",
  SECURE_INPUT_ACTIVE: "安全输入已开启。",
  SECURITY_PROMPT_ACTIVE: "系统安全弹窗处于活动状态。",
  PROBE_UNAVAILABLE: "无法确认当前屏幕安全状态。",
  CAPTURE_FAILED: "单窗捕获失败。",
  OCR_BUSY: "本地 OCR 正忙。",
  OCR_TIMEOUT: "本地 OCR 超时。",
  OCR_RESULT_TOO_LARGE: "结果过大，请缩小区域或降低 limit。",
  OCR_FAILED: "本地 OCR 未完成。",
  CANCELLED: "只读 OCR 已取消。",
  PAUSED: "只读 OCR 已被接管中断。",
});

export function ocrFailure(code) {
  if (code === "SECURITY_PROMPT_PROTECTED") code = "SECURITY_PROMPT_ACTIVE";
  if (code === "SECURITY_PROMPT_UNVERIFIED") code = "PROBE_UNAVAILABLE";
  if (typeof code !== "string" || !Object.hasOwn(ERRORS, code)) code = "OCR_FAILED";
  return { isError: true, code, content: [{ type: "text", text: `[${code}] ${ERRORS[code]}` }] };
}

function projectBox(raw) {
  const { x, y, w, h, centerX, centerY } = raw ?? {};
  if (![x, y, w, h, centerX, centerY].every(Number.isFinite) || w <= 0 || h <= 0 ||
      Math.abs(centerX - (x + w / 2)) > 1e-6 || Math.abs(centerY - (y + h / 2)) > 1e-6) return null;
  return { x, y, w, h, centerX, centerY };
}

// Never pass a helper's raw reply through to MCP. Both frontends have the same
// byte budget; reject oversized output rather than truncating JSON mid-object.
export function buildOcrResult(result, options) {
  const { pid, processToken, windowId } = result;
  const { x, y, width, height } = result.boundsPt ?? {};
  if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0 ||
      !Array.isArray(result.matches) || result.matches.length > (options.limit ?? 60)) {
    return ocrFailure("OCR_FAILED");
  }
  const matches = [];
  for (const hit of result.matches) {
    const { text, confidence } = hit ?? {};
    const windowPt = projectBox(hit?.windowPt);
    const screenPt = projectBox(hit?.screenPt);
    if (typeof text !== "string" || !text || !Number.isFinite(confidence) ||
        confidence < (options.minConfidence ?? 0.3) || confidence > 1 || !windowPt || !screenPt ||
        windowPt.x < 0 || windowPt.y < 0 || windowPt.x + windowPt.w > width + 1e-6 ||
        windowPt.y + windowPt.h > height + 1e-6 || Math.abs(screenPt.x - (x + windowPt.x)) > 1e-6 ||
        Math.abs(screenPt.y - (y + windowPt.y)) > 1e-6 ||
        screenPt.w !== windowPt.w || screenPt.h !== windowPt.h) return ocrFailure("OCR_FAILED");
    matches.push({ text, confidence, windowPt, screenPt });
  }
  const payload = { pid, processToken, windowId, boundsPt: { x, y, width, height }, matches };
  const response = { isError: false, content: [{ type: "text", text: JSON.stringify(payload) }] };
  return Buffer.byteLength(JSON.stringify(response)) > REPL_MAX_RESULT_BYTES
    ? ocrFailure("OCR_RESULT_TOO_LARGE")
    : response;
}

export async function requestOcr(broker, args, { source = "ai", signal } = {}) {
  if (signal?.aborted) return ocrFailure("CANCELLED");
  try {
    // No legacy tools/call fallback: older brokers could treat an unknown tool as a write.
    const res = await broker.request("state/ocr", { arguments: args, source }, { signal });
    if (signal?.aborted) return ocrFailure("CANCELLED");
    if (res?.isError || !Array.isArray(res?.content)) return ocrFailure(res?.code);
    return res;
  } catch (err) {
    if (signal?.aborted || err?.aborted) return ocrFailure("CANCELLED");
    if (err?.rpcCode === -32601) return ocrFailure("LEGACY_BROKER");
    return ocrFailure(err?.code);
  }
}
