import { execFile, spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { promisify } from "node:util";
import { BROWSER_TITLE_SUFFIX_PATTERN, MAX_LINE_BUFFER_BYTES } from "./constants.mjs";

const execFileAsync = promisify(execFile);
const DEFAULT_CALL_TIMEOUT_MS = 2500;

const MAX_INVOKE_MENU_PATH_SEGMENTS = 6;
const MIN_INVOKE_MENU_PATH_SEGMENTS = 2;
const MAX_INVOKE_MENU_SEGMENT_BYTES = 128;

/**
 * Normalize a macOS menu title/label for unique exact sibling matching:
 * Unicode NFC + trim + unify ASCII `...` and Unicode ellipsis `…`.
 */
export function normalizeMenuLabel(raw) {
  if (typeof raw !== "string") return "";
  return raw.trim().normalize("NFC").replace(/\.\.\./gu, "\u2026");
}

/**
 * Validate closed-schema arguments for `invoke_menu`:
 * `{ app: non-empty string, window_id: positive safe int, path: string[2..6] }`.
 */
export function validateInvokeMenuArgs(rawArgs) {
  if (!rawArgs || typeof rawArgs !== "object" || Array.isArray(rawArgs)) {
    return {
      ok: false,
      code: "INVALID_ARGS",
      message: "invoke_menu requires an argument object { app, window_id, path }.",
    };
  }
  const allowedKeys = new Set(["app", "window_id", "path"]);
  for (const k of Object.keys(rawArgs)) {
    if (!allowedKeys.has(k)) {
      return {
        ok: false,
        code: "INVALID_ARGS",
        message: `invoke_menu received unsupported parameter '${k}'.`,
      };
    }
  }
  if (typeof rawArgs.app !== "string" || !rawArgs.app.trim()) {
    return {
      ok: false,
      code: "INVALID_ARGS",
      message: "invoke_menu requires a non-empty string 'app'.",
    };
  }
  if (!Number.isSafeInteger(rawArgs.window_id) || rawArgs.window_id <= 0) {
    return {
      ok: false,
      code: "INVALID_ARGS",
      message: "invoke_menu requires a positive integer 'window_id'.",
    };
  }
  if (
    !Array.isArray(rawArgs.path) ||
    rawArgs.path.length < MIN_INVOKE_MENU_PATH_SEGMENTS ||
    rawArgs.path.length > MAX_INVOKE_MENU_PATH_SEGMENTS
  ) {
    return {
      ok: false,
      code: "INVALID_ARGS",
      message: `invoke_menu requires 'path' with ${MIN_INVOKE_MENU_PATH_SEGMENTS}..${MAX_INVOKE_MENU_PATH_SEGMENTS} non-empty menu segments.`,
    };
  }
  const cleanPath = [];
  for (let i = 0; i < rawArgs.path.length; i += 1) {
    const seg = rawArgs.path[i];
    if (typeof seg !== "string" || !seg.trim()) {
      return {
        ok: false,
        code: "INVALID_ARGS",
        message: `invoke_menu path[${i}] must be a non-empty string.`,
      };
    }
    if (Buffer.byteLength(seg, "utf8") > MAX_INVOKE_MENU_SEGMENT_BYTES) {
      return {
        ok: false,
        code: "INVALID_ARGS",
        message: `invoke_menu path[${i}] exceeds ${MAX_INVOKE_MENU_SEGMENT_BYTES} UTF-8 bytes.`,
      };
    }
    cleanPath.push(seg);
  }
  return {
    ok: true,
    value: {
      app: rawArgs.app.trim(),
      window_id: rawArgs.window_id,
      path: cleanPath,
    },
  };
}

/**
 * Return whether an adapter or bridge response indicates an uncertain `sent_unknown` write.
 */
export function isWriteOutcomeUnknown(res) {
  return Boolean(
    res &&
      (res.deliveryState === "sent_unknown" ||
        res._deliveryReceipt?.delivery === "sent_unknown" ||
        res.code === "WRITE_OUTCOME_UNKNOWN" ||
        res.reason === "WRITE_OUTCOME_UNKNOWN")
  );
}

/**
 * Throw `WRITE_OUTCOME_UNKNOWN` immediately if a low-level window write returned `sent_unknown`.
 */
export function throwIfSentUnknown(res, label = "AX bridge write") {
  if (res?.deliveryState === "sent_unknown") {
    const err = new Error(`${label} (${res.reason || "sent_unknown"})`);
    err.code = res.code || "WRITE_OUTCOME_UNKNOWN";
    err.deliveryState = "sent_unknown";
    err.dispatched = true;
    err.partial = Boolean(res.partial);
    err.fatal = Boolean(res.fatal);
    if (res.securityPrompt) err.securityPrompt = res.securityPrompt;
    err.reason = res.reason || "sent_unknown";
    err.detail = res;
    throw err;
  }
  return res;
}

/**
 * Re-throw abort or uncertain-write errors so catch-all fallbacks never swallow or retry them.
 */
export function rethrowIfWriteOutcomeUnknown(err) {
  if (err?.aborted || isWriteOutcomeUnknown(err)) {
    throw err;
  }
}

export const AX_SCROLLBAR_PERFORM_JXA = String.raw`
function performAxScrollOnBar(bar, sign, pageAmount, stepAction) {
  var beforeObj = readAttr(bar, "AXValue");
  var beforeNum = beforeObj !== null ? Number(ObjC.unwrap(beforeObj)) : null;
  var didShift = false;
  if (Number.isFinite(beforeNum)) {
    var settableRef = Ref();
    if (Number($.AXUIElementIsAttributeSettable(bar, $("AXValue"), settableRef)) === 0 && settableRef[0]) {
      var nextVal = Math.max(0, Math.min(1, beforeNum + sign * 0.1 * pageAmount));
      if (Math.abs(nextVal - beforeNum) > 1e-6 && Number($.AXUIElementSetAttributeValue(bar, $("AXValue"), $(nextVal))) === 0) {
        didShift = true;
      }
    }
  }
  if (!didShift) {
    var steps = Math.max(1, Math.min(8, Math.round(pageAmount * 3)));
    var stepsOk = 0;
    for (var s = 0; s < steps; s++) {
      if (Number($.AXUIElementPerformAction(bar, $(stepAction))) === 0) {
        didShift = true;
        stepsOk += 1;
      }
    }
    if (steps > 1 && stepsOk > 0 && stepsOk < steps) {
      return {
        delivered: false,
        verified: false,
        deliveryState: "sent_unknown",
        reason: "partial_ax_scroll"
      };
    }
  }
  var afterObj = readAttr(bar, "AXValue");
  var afterNum = afterObj !== null ? Number(ObjC.unwrap(afterObj)) : null;
  var verified = Number.isFinite(beforeNum) && Number.isFinite(afterNum) && Math.abs(afterNum - beforeNum) > 1e-5;
  return { delivered: didShift, verified: verified, reason: didShift ? "ok" : "inert_scrollbar" };
}
`;

/**
 * Persistent warm JXA (`osascript -l JavaScript`) bridge to macOS ApplicationServices / AppKit / CoreGraphics.
 *
 * Eliminates ~60-90ms per-call subprocess spawn overhead (warm roundtrip ~0.25ms),
 * wakes lazy Chromium/Electron AX trees (`AXManualAccessibility`),
 * and retains live `AXUIElementRef` handles in memory across snapshots (`s1..sN`) so
 * background asynchronous DOM/view destruction, text mutation, modal sheets, and layout shifts
 * are caught BEFORE dispatching clicks (`STALE_REF`).
 */
export const BRIDGE_JXA_SOURCE = String.raw`
// codex-style-computer-use-ax-bridge
ObjC.import("CoreFoundation");
ObjC.import("Foundation");
ObjC.import("ApplicationServices");
ObjC.import("AppKit");
ObjC.import("CoreGraphics");

ObjC.bindFunction("CFRelease", ["void", ["void*"]]);
ObjC.bindFunction("CFCopyDescription", ["id", ["void*"]]);
ObjC.bindFunction("CFRunLoopRunInMode", ["int", ["void*", "double", "bool"]]);
var hasAxGetWindowFn = false;
try {
  ObjC.bindFunction("_AXUIElementGetWindow", ["int", ["id", "unsigned int*"]]);
  hasAxGetWindowFn = typeof $._AXUIElementGetWindow === "function";
} catch (e) {}
try {
  ObjC.bindFunction("CFGetTypeID", ["unsigned long", ["void*"]]);
  ObjC.bindFunction("CFArrayGetCount", ["long", ["void*"]]);
  ObjC.bindFunction("CFArrayGetValueAtIndex", ["void*", ["void*", "long"]]);
} catch (e) {}
var hasUnicodeKeyboardFn = false;
try {
  ObjC.bindFunction("CGEventKeyboardSetUnicodeString", ["void", ["void*", "uint64_t", "void*"]]);
  hasUnicodeKeyboardFn = true;
} catch (e) {}
var hasSkyLightWindowPost = false;
try {
  $.NSBundle.bundleWithPath($("/System/Library/PrivateFrameworks/SkyLight.framework")).load;
  ObjC.bindFunction("CGEventSetWindowLocation", ["void", ["void*", "double", "double"]]);
  ObjC.bindFunction("SLEventPostToPid", ["void", ["int", "void*"]]);
  ObjC.bindFunction("SLEventSetIntegerValueField", ["void", ["void*", "uint32_t", "int64_t"]]);
  hasSkyLightWindowPost = true;
} catch (e) {}
var windowEventSeq = 1000;
var SYNTHETIC_EVENT_TAG = 0;
var USER_DATA_FIELD = typeof $.kCGEventSourceUserData === "number" ? $.kCGEventSourceUserData : 42;
function stampSyntheticUserData(ev, explicitTag) {
  var tag = explicitTag !== undefined && explicitTag !== null && Number(explicitTag) !== 0
    ? Number(explicitTag)
    : SYNTHETIC_EVENT_TAG;
  if (tag && ev) {
    try {
      $.CGEventSetIntegerValueField(ev, USER_DATA_FIELD, tag);
    } catch (e) {}
  }
}
var hasScreenCapturePreflight = false;
try {
  ObjC.bindFunction("CGPreflightScreenCaptureAccess", ["bool", []]);
  hasScreenCapturePreflight = true;
} catch (e) {}
var hasScrollWheel2Fn = typeof $.CGEventCreateScrollWheelEvent2 === "function";
var hasSetLocationFn = typeof $.CGEventSetLocation === "function";
var BATCH_ATTRS = null;
var BATCH_ATTR_KEYS = ["AXRole", "AXRoleDescription", "AXIdentifier", "AXDOMIdentifier", "AXTitle", "AXDescription", "AXHelp"];
var CF_STRING_TYPE_ID = -1;
try {
  if (typeof $.CFStringGetTypeID === "function" && typeof $.CFArrayGetCount === "function") {
    CF_STRING_TYPE_ID = Number($.CFStringGetTypeID());
  }
} catch (e) {}
try {
  if ($.NSMutableArray && $.NSMutableArray.array && typeof $.CFArrayCreateCopy === "function") {
    var _attrNs = $.NSMutableArray.array;
    for (var _bi = 0; _bi < BATCH_ATTR_KEYS.length; _bi++) {
      _attrNs.addObject($(BATCH_ATTR_KEYS[_bi]));
    }
    BATCH_ATTRS = $.CFArrayCreateCopy(null, _attrNs);
  } else {
    var _tmpAttrs = [];
    for (var _bi2 = 0; _bi2 < BATCH_ATTR_KEYS.length; _bi2++) {
      _tmpAttrs.push($(BATCH_ATTR_KEYS[_bi2]));
    }
    BATCH_ATTRS = $.NSArray.arrayWithArray(_tmpAttrs);
  }
} catch (e) {}

// Apply process-wide AX messaging timeout so child AXUIElementRefs never block for 6s
try {
  var sysWide = $.AXUIElementCreateSystemWide();
  $.AXUIElementSetMessagingTimeout(sysWide, 0.75);
} catch (e) {}

var MAX_RETAINED_SNAPSHOTS = 20;
var MAX_STDIN_BUFFER_CHARS = 4 * 1024 * 1024;
var EDITABLE_ROLES = {
  AXTextField: true,
  AXTextArea: true,
  AXSearchField: true,
  AXComboBox: true,
  AXSecureTextField: true
};
var SAFE_INSERT_ROLES = ["AXTextField", "AXTextArea", "AXSearchField", "AXComboBox"];
var TERMINAL_BUNDLE_ID_SET = {
  "co.zeit.hyper": true,
  "com.apple.Terminal": true,
  "com.github.wez.wezterm": true,
  "com.googlecode.iterm2": true,
  "com.mitchellh.ghostty": true,
  "dev.warp.Warp-Stable": true,
  "dev.zed.Zed.Helper": true,
  "io.alacritty": true,
  "net.kovidgoyal.kitty": true,
  "org.alacritty": true
};
function tokOfApp(a) {
  if (!a || a.isNil() || !a.launchDate || a.launchDate.isNil()) return null;
  return Number(a.processIdentifier) + ":" + Number(a.launchDate.timeIntervalSince1970).toFixed(6);
}
function tokMatchStr(a, b) {
  if (!a || !b) return false;
  var pa = String(a).split(":"), pb = String(b).split(":");
  return pa[0] === pb[0] && Math.abs(Number(pa[1]) - Number(pb[1])) <= 2.0;
}

var retainedOrder = [];
var retainedSnapshots = {};
var retainedResolvedTargets = {};
var retainedResolvedOrder = [];
var nextResolvedTargetSeq = 1;
var MAX_RETAINED_RESOLVED_TARGETS = 24;
var RESOLVED_TARGET_TTL_SEC = 15;
var BROWSER_TITLE_SUFFIX_RE = new RegExp(${JSON.stringify(BROWSER_TITLE_SUFFIX_PATTERN)}, "iu");

function stripBrowserTitleSuffix(title) {
  return String(title || "").trim().replace(BROWSER_TITLE_SUFFIX_RE, "").trim();
}

function pumpRunLoop() {
  try {
    $.CFRunLoopRunInMode($.kCFRunLoopDefaultMode, 0.0, true);
  } catch (e) {}
}

function castOutRefAndRelease(outRef) {
  if (outRef === null || outRef === undefined) return null;
  var obj = ObjC.castRefToObject(outRef);
  try {
    $.CFRelease(outRef);
  } catch (e) {}
  return obj;
}

function readAttrWithCode(el, name) {
  var out = Ref();
  var code = Number($.AXUIElementCopyAttributeValue(el, $(name), out));
  if (code !== 0 || out[0] === null || out[0] === undefined) {
    return { code: code, val: null };
  }
  return { code: 0, val: castOutRefAndRelease(out[0]) };
}

function readAttr(el, name) {
  return readAttrWithCode(el, name).val;
}

function unwrapStr(obj) {
  if (!obj) return "";
  try {
    var raw = ObjC.unwrap(obj);
    return raw === undefined || raw === null ? "" : String(raw);
  } catch (e) {
    return "";
  }
}

function readStr(el, name) {
  return unwrapStr(readAttr(el, name));
}

function readBool(el, name) {
  var obj = readAttr(el, name);
  if (obj === null || obj === undefined) return null;
  if (typeof obj === "boolean") return obj;
  try {
    return Boolean(ObjC.unwrap(obj));
  } catch (e) {
    return null;
  }
}

function readBounds(el) {
  var posOut = Ref();
  var sizeOut = Ref();
  var pOk = Number($.AXUIElementCopyAttributeValue(el, $("AXPosition"), posOut)) === 0 && Boolean(posOut[0]);
  if (!pOk) return null;
  var sOk = Number($.AXUIElementCopyAttributeValue(el, $("AXSize"), sizeOut)) === 0 && Boolean(sizeOut[0]);
  try {
    if (!sOk) return null;
    var posDesc = String(ObjC.unwrap($.CFCopyDescription(posOut[0])) || "");
    var sizeDesc = String(ObjC.unwrap($.CFCopyDescription(sizeOut[0])) || "");
    var xm = /x:\s*(-?\d+(?:\.\d+)?)/.exec(posDesc);
    var ym = /y:\s*(-?\d+(?:\.\d+)?)/.exec(posDesc);
    var wm = /w:\s*(-?\d+(?:\.\d+)?)/.exec(sizeDesc);
    var hm = /h:\s*(-?\d+(?:\.\d+)?)/.exec(sizeDesc);
    if (!xm || !ym || !wm || !hm) return null;
    return {
      x: Number(xm[1]),
      y: Number(ym[1]),
      w: Number(wm[1]),
      h: Number(hm[1])
    };
  } catch (e) {
    return null;
  } finally {
    if (pOk && posOut[0]) {
      try { $.CFRelease(posOut[0]); } catch (e1) {}
    }
    if (sOk && sizeOut[0]) {
      try { $.CFRelease(sizeOut[0]); } catch (e2) {}
    }
  }
}

function getActionNames(el) {
  var out = Ref();
  if (Number($.AXUIElementCopyActionNames(el, out)) !== 0 || !out[0]) return [];
  var nsArr = castOutRefAndRelease(out[0]);
  var len = nsArr && nsArr.count ? Number(nsArr.count) : 0;
  var res = [];
  for (var i = 0; i < len; i++) {
    res.push(String(ObjC.unwrap(nsArr.objectAtIndex(i)) || ""));
  }
  return res;
}

function createAppElement(pid, timeoutSec) {
  var appEl = $.AXUIElementCreateApplication(pid);
  try {
    $.AXUIElementSetMessagingTimeout(appEl, timeoutSec || 0.75);
  } catch (e) {}
  return appEl;
}

function selectTargetWindow(appEl, preferredTitle, preferredWid) {
  var reqWid = Number(preferredWid || 0);
  var preferredWin = readAttr(appEl, "AXFocusedWindow") || readAttr(appEl, "AXMainWindow");
  if (reqWid > 0) {
    if (preferredWin && getAxWindowId(preferredWin) === reqWid) {
      return preferredWin;
    }
    var widWins = readAttr(appEl, "AXWindows");
    var widCount = widWins && widWins.count ? Number(widWins.count) : 0;
    for (var wi = 0; wi < widCount; wi++) {
      var wByWid = widWins.objectAtIndex(wi);
      if (getAxWindowId(wByWid) === reqWid) {
        return wByWid;
      }
    }
  }
  if (preferredWin && (!preferredTitle || readStr(preferredWin, "AXTitle") === preferredTitle)) {
    return preferredWin;
  }
  var wins = readAttr(appEl, "AXWindows");
  var count = wins && wins.count ? Number(wins.count) : 0;
  if (preferredTitle) {
    for (var i = 0; i < count; i++) {
      var candidate = wins.objectAtIndex(i);
      if (readStr(candidate, "AXTitle") === preferredTitle) {
        return candidate;
      }
    }
    var cleanPreferredTitle = stripBrowserTitleSuffix(preferredTitle);
    if (cleanPreferredTitle) {
      if (preferredWin && stripBrowserTitleSuffix(readStr(preferredWin, "AXTitle")) === cleanPreferredTitle) {
        return preferredWin;
      }
      for (var si = 0; si < count; si++) {
        var sCand = wins.objectAtIndex(si);
        if (stripBrowserTitleSuffix(readStr(sCand, "AXTitle")) === cleanPreferredTitle) {
          return sCand;
        }
      }
    }
  }
  if (preferredWin) return preferredWin;
  var mainWin = readAttr(appEl, "AXMainWindow") || readAttr(appEl, "AXFocusedWindow");
  if (mainWin) return mainWin;
  if (count > 0) {
    var best = wins.objectAtIndex(0);
    var bestArea = 0;
    for (var j = 0; j < count; j++) {
      var w = wins.objectAtIndex(j);
      var b = readBounds(w);
      var area = b ? b.w * b.h : 0;
      if (area > bestArea) {
        bestArea = area;
        best = w;
      }
    }
    return best;
  }
  return null;
}

function detectWindowModalState(appEl, winEl) {
  if (!winEl) return false;
  var sheets = readAttr(winEl, "AXSheets");
  if (sheets && sheets.count && Number(sheets.count) > 0) return true;
  var subrole = readStr(winEl, "AXSubrole");
  if (subrole === "AXDialog" || subrole === "AXSystemDialog") return true;
  var focusedWin = readAttr(appEl, "AXFocusedWindow");
  if (focusedWin) {
    var fRole = readStr(focusedWin, "AXSubrole");
    var fModal = readBool(focusedWin, "AXModal");
    if (fModal === true || fRole === "AXDialog" || fRole === "AXSystemDialog") {
      return true;
    }
  }
  return false;
}

function walkWindowPreorder(winEl, maxNodes, budgetSec) {
  var nodes = [];
  var incomplete = false;
  if (!winEl) return { nodes: nodes, incomplete: false };
  var nodeCap = Number(maxNodes) > 0 ? Number(maxNodes) : 1000;
  var deadlineSec = Number(budgetSec) > 0 ? Number(budgetSec) : 1.2;
  var startUptime = Number($.NSProcessInfo.processInfo.systemUptime || 0);
  var hasBatchApi = Boolean(BATCH_ATTRS && typeof $.AXUIElementCopyMultipleAttributeValues === "function");

  function safeExtractStr(val) {
    if (!val) return "";
    try {
      if (typeof val.isNil === "function" && val.isNil()) return "";
      if (typeof val.isKindOfClass === "function") {
        var nsStrCls = $.NSString && $.NSString.class ? $.NSString.class : $.NSString;
        if (!nsStrCls || !Boolean(val.isKindOfClass(nsStrCls))) return "";
      } else if (typeof val !== "string" && val.__val === undefined) {
        return "";
      }
      var s = ObjC.unwrap(val);
      return s === undefined || s === null ? "" : String(s);
    } catch (e) {
      return "";
    }
  }

  function readNodeAttrs(el) {
    if (hasBatchApi) {
      var batchOut = Ref();
      var err = Number($.AXUIElementCopyMultipleAttributeValues(el, BATCH_ATTRS, 0, batchOut));
      if (err === 0 && batchOut[0]) {
        var vals = ["", "", "", "", "", "", ""];
        if (typeof $.CFArrayGetCount === "function" && CF_STRING_TYPE_ID >= 0) {
          var cfRes = batchOut[0];
          var cnt = Math.min(7, Number($.CFArrayGetCount(cfRes)));
          for (var bi = 0; bi < cnt; bi++) {
            var p = $.CFArrayGetValueAtIndex(cfRes, bi);
            if (p && Number($.CFGetTypeID(p)) === CF_STRING_TYPE_ID) {
              var u = ObjC.unwrap(ObjC.castRefToObject(p));
              if (u !== undefined && u !== null) vals[bi] = String(u);
            }
          }
          try { $.CFRelease(cfRes); } catch (e) {}
        } else {
          var nsArr = castOutRefAndRelease(batchOut[0]);
          var ncnt = nsArr && nsArr.count ? Math.min(7, Number(nsArr.count)) : 0;
          for (var ni = 0; ni < ncnt; ni++) {
            vals[ni] = safeExtractStr(nsArr.objectAtIndex(ni));
          }
        }
        var axRole = vals[0];
        var ch = axRole === "AXStaticText" || axRole === "AXImage" ? null : readAttr(el, "AXChildren");
        return {
          axRole: axRole,
          roleDesc: vals[1],
          id: vals[2] || vals[3],
          title: vals[4],
          desc: vals[5],
          help: vals[6],
          children: ch
        };
      }
      if (err !== -25208) {
        return {
          axRole: "",
          roleDesc: "",
          id: "",
          title: "",
          desc: "",
          help: "",
          children: null
        };
      }
    }
    return {
      axRole: readStr(el, "AXRole"),
      roleDesc: readStr(el, "AXRoleDescription"),
      id: readStr(el, "AXIdentifier") || readStr(el, "AXDOMIdentifier"),
      title: readStr(el, "AXTitle"),
      desc: readStr(el, "AXDescription"),
      help: readStr(el, "AXHelp"),
      children: readAttr(el, "AXChildren")
    };
  }

  var stack = [winEl];
  while (stack.length > 0 && nodes.length < nodeCap) {
    if (nodes.length > 0 && (nodes.length & 7) === 0) {
      var elapsed = Number($.NSProcessInfo.processInfo.systemUptime || 0) - startUptime;
      if (elapsed >= deadlineSec) {
        incomplete = true;
        break;
      }
    }
    var cur = stack.pop();
    var info = readNodeAttrs(cur);
    nodes.push({
      order: nodes.length,
      el: cur,
      axRole: info.axRole,
      roleDesc: info.roleDesc,
      id: info.id,
      title: info.title,
      desc: info.desc,
      help: info.help,
      staticLabel: info.title || info.desc || ""
    });
    var ch = info.children;
    if (ch && ch.count) {
      var len = Math.min(Number(ch.count), nodeCap);
      for (var i = len - 1; i >= 0; i--) {
        stack.push(ch.objectAtIndex(i));
      }
    }
  }
  if (stack.length > 0 && nodes.length >= nodeCap) {
    incomplete = true;
  }
  return { nodes: nodes, incomplete: incomplete };
}

function normStr(s) {
  return String(s || "").trim().toLowerCase();
}

function roleMatches(metaRole, node) {
  if (!metaRole) return true;
  var want = normStr(metaRole);
  if (!want) return true;
  if (want === normStr(node.roleDesc) || want === normStr(node.axRole)) return true;
  var wantCompact = want.replace(/^ax/, "").replace(/\s+/g, "");
  var axCompact = normStr(node.axRole).replace(/^ax/, "").replace(/\s+/g, "");
  var descCompact = normStr(node.roleDesc).replace(/\s+/g, "");
  if (wantCompact && (wantCompact === axCompact || wantCompact === descCompact)) return true;
  if (
    (wantCompact === "button" || want === "按钮") &&
    (axCompact === "button" || axCompact === "popupbutton" || axCompact === "menubutton")
  ) {
    return true;
  }
  return false;
}

function extractPrimaryHint(rawText) {
  if (!rawText || rawText === "[redacted]") return "";
  var cleaned = String(rawText)
    .replace(/,?\s*Value:\s*.*$/i, "")
    .replace(/\s+Selected(?:\s|$).*$/i, "")
    .replace(/\s+Focused(?:\s|$).*$/i, "")
    .trim();
  return cleaned;
}

function labelMatches(hint, helpHint, node) {
  if (!hint && !helpHint) return true;
  var h = normStr(hint);
  var t = normStr(node.title);
  var d = normStr(node.desc);
  var hp = normStr(node.help);
  if (h) {
    if (t === h || d === h || hp === h) return true;
    if (t && (h.indexOf(t) === 0 || t.indexOf(h) === 0)) return true;
    if (d && (h.indexOf(d) === 0 || d.indexOf(h) === 0)) return true;
  }
  if (helpHint && hp && hp === normStr(helpHint)) return true;
  return false;
}

function handlePermissions() {
  var ax = typeof $.AXIsProcessTrusted === "function" ? Boolean($.AXIsProcessTrusted()) : null;
  var sr = hasScreenCapturePreflight ? Boolean($.CGPreflightScreenCaptureAccess()) : null;
  return { platform: "darwin", accessibility: ax, screenRecording: sr };
}

function handleProcessInfo(params) {
  pumpRunLoop();
  var pid = Number(params.pid || 0);
  if (!pid || pid <= 0) return { alive: false, pid: pid };
  var app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(pid);
  if (!app || app.isNil() || Boolean(app.terminated)) {
    return { alive: false, pid: pid, guiApp: false };
  }
  var bid = app.bundleIdentifier && !app.bundleIdentifier.isNil() ? String(ObjC.unwrap(app.bundleIdentifier)) : null;
  var name = app.localizedName && !app.localizedName.isNil() ? String(ObjC.unwrap(app.localizedName)) : null;
  var launchTs = app.launchDate && !app.launchDate.isNil() ? Number(app.launchDate.timeIntervalSince1970) : null;
  var token = launchTs !== null ? (pid + ":" + launchTs.toFixed(6)) : null;
  return {
    alive: true,
    guiApp: true,
    pid: pid,
    bundleId: bid,
    displayName: name,
    launchTs: launchTs,
    processToken: token
  };
}

function handleFrontmostApp() {
  pumpRunLoop();
  var front = $.NSWorkspace.sharedWorkspace.frontmostApplication;
  if (!front || front.isNil()) return null;
  var pid = Number(front.processIdentifier);
  if (!pid || pid <= 0) return null;
  var bid = front.bundleIdentifier && !front.bundleIdentifier.isNil() ? String(ObjC.unwrap(front.bundleIdentifier)) : null;
  var name = front.localizedName && !front.localizedName.isNil() ? String(ObjC.unwrap(front.localizedName)) : null;
  var launchTs = front.launchDate && !front.launchDate.isNil() ? Number(front.launchDate.timeIntervalSince1970) : null;
  var token = launchTs !== null ? (pid + ":" + launchTs.toFixed(6)) : null;
  return { pid: pid, bundleId: bid, displayName: name, processToken: token };
}

function handleRestoreFrontmost(params) {
  var pid = Number(params.pid || 0);
  if (!pid || pid <= 0) return { ok: false, reason: "invalid_pid", definitive: true };
  var guarded = Boolean(params.guarded);
  var expFrontPid = Number(params.expectedFrontmostPid || 0);
  var expFrontTok = params.expectedFrontmostProcessToken ? String(params.expectedFrontmostProcessToken) : "";
  var expRestoreTok = params.expectedRestoreProcessToken ? String(params.expectedRestoreProcessToken) : "";
  if (guarded && (!expFrontPid || expFrontPid <= 0)) {
    return { ok: false, reason: "missing_expected_frontmost", definitive: true };
  }
  if (guarded) {
    if (typeof $.CGEventSourceSecondsSinceLastEventType !== "function") {
      return { ok: false, reason: "gesture_probe_unavailable", definitive: true };
    }
    var hidState = typeof $.kCGEventSourceStateHIDSystemState === "number" ? $.kCGEventSourceStateHIDSystemState : 1;
    var rawLookbackMs = Number(params.humanGestureLookbackMs);
    var lookbackSec = Math.max(0.05, Math.min(10.0, (Number.isFinite(rawLookbackMs) && rawLookbackMs > 0 ? rawLookbackMs : 900) / 1000));
    var sinceLeft = Number($.CGEventSourceSecondsSinceLastEventType(hidState, 1));
    var sinceRight = Number($.CGEventSourceSecondsSinceLastEventType(hidState, 3));
    var sinceOther = Number($.CGEventSourceSecondsSinceLastEventType(hidState, 25));
    var sinceFlags = Number($.CGEventSourceSecondsSinceLastEventType(hidState, 12));
    if (
      !Number.isFinite(sinceLeft) ||
      !Number.isFinite(sinceRight) ||
      !Number.isFinite(sinceOther) ||
      !Number.isFinite(sinceFlags)
    ) {
      return { ok: false, reason: "gesture_probe_invalid", definitive: true };
    }
    if (
      sinceLeft < lookbackSec ||
      sinceRight < lookbackSec ||
      sinceOther < lookbackSec ||
      sinceFlags < lookbackSec
    ) {
      return { ok: false, reason: "human_gesture_recent", definitive: true };
    }
  }
  if (expFrontPid > 0 || expFrontTok) {
    var cur = $.NSWorkspace.sharedWorkspace.frontmostApplication;
    if (!cur || cur.isNil()) {
      return { ok: false, reason: "foreground_changed", definitive: true };
    }
    if (expFrontPid > 0 && Number(cur.processIdentifier) !== expFrontPid) {
      return { ok: false, reason: "foreground_changed", definitive: true };
    }
    if (expFrontTok && !tokMatchStr(tokOfApp(cur), expFrontTok)) {
      return { ok: false, reason: "foreground_changed", definitive: true };
    }
  }
  var app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(pid);
  if (!app || app.isNil() || Boolean(app.terminated)) {
    return { ok: false, reason: "restore_target_exited", definitive: true };
  }
  if (expRestoreTok && !tokMatchStr(tokOfApp(app), expRestoreTok)) {
    return { ok: false, reason: "restore_target_restarted", definitive: true };
  }
  var guardRes = evaluateJxaSecurityPromptGuard({
    routeKind: "focus_restore",
    pid: pid,
    requiresForegroundFocus: true
  });
  if (!guardRes.ok) {
    return {
      ok: false,
      delivered: false,
      deliveryState: "not_sent",
      fatal: true,
      code: guardRes.code,
      reason: guardRes.reason,
      securityPrompt: guardRes.securityPrompt,
      definitive: true
    };
  }
  var ok = Boolean(app.activateWithOptions(2));
  return ok ? { ok: true, definitive: true } : { ok: false, reason: "activate_failed", definitive: true };
}

function handleFindRunningApp(params) {
  pumpRunLoop();
  var rawQuery = String(params.appQuery || "").trim();
  if (!rawQuery) return null;
  var requireUnique = Boolean(params.requireUnique);
  var want = rawQuery.replace(/\.app$/i, "").toLowerCase();
  var isCanonicalBundle =
    requireUnique &&
    !/\.app$/i.test(rawQuery) &&
    /^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+){2,}$/.test(rawQuery);
  var running = $.NSWorkspace.sharedWorkspace.runningApplications;
  var count = running && running.count ? Number(running.count) : 0;
  var matched = null;
  for (var i = 0; i < count; i++) {
    var app = running.objectAtIndex(i);
    if (!app || app.isNil() || Boolean(app.terminated)) continue;
    var pid = Number(app.processIdentifier);
    if (!pid || pid <= 0) continue;
    var bid = app.bundleIdentifier && !app.bundleIdentifier.isNil() ? String(ObjC.unwrap(app.bundleIdentifier)) : "";
    var name = app.localizedName && !app.localizedName.isNil() ? String(ObjC.unwrap(app.localizedName)) : "";
    var bidNorm = bid.toLowerCase();
    var nameNorm = name.replace(/\.app$/i, "").toLowerCase();
    var isMatch = isCanonicalBundle
      ? Boolean(bidNorm && bidNorm === want)
      : Boolean((bidNorm && bidNorm === want) || (nameNorm && nameNorm === want));
    if (isMatch) {
      var launchTs = app.launchDate && !app.launchDate.isNil() ? Number(app.launchDate.timeIntervalSince1970) : null;
      var candidate = {
        alive: true,
        pid: pid,
        bundleId: bid || null,
        displayName: name || null,
        processToken: launchTs !== null ? (pid + ":" + launchTs.toFixed(6)) : null
      };
      if (!requireUnique) return candidate;
      if (matched && matched.pid !== candidate.pid) {
        return {
          alive: false,
          ambiguous: true,
          pid: null,
          bundleId: null,
          displayName: null,
          processToken: null
        };
      }
      matched = candidate;
    }
  }
  return matched;
}

function handleEnsureManualAx(params) {
  var pid = Number(params.pid || 0);
  if (!pid || pid <= 0) return { supported: false, changed: false, enabled: false, definitive: false };
  var appEl = createAppElement(pid, 0.5);
  var settableRef = Ref();
  var code = Number($.AXUIElementIsAttributeSettable(appEl, $("AXManualAccessibility"), settableRef));
  if (code !== 0 || !settableRef[0]) {
    // -25205 = AttributeUnsupported, -25212 = NoValue (definitive non-Chromium Cocoa app)
    var definitive = (code === 0 && !settableRef[0]) || code === -25205 || code === -25212;
    return { supported: false, changed: false, enabled: false, definitive: definitive, code: code };
  }
  var current = readBool(appEl, "AXManualAccessibility");
  if (current === true) {
    return { supported: true, changed: false, enabled: true, definitive: true, code: 0 };
  }
  var setCode = Number($.AXUIElementSetAttributeValue(appEl, $("AXManualAccessibility"), $(true)));
  return {
    supported: true,
    changed: setCode === 0,
    enabled: setCode === 0,
    definitive: setCode === 0,
    code: setCode
  };
}

function handleBindSnapshot(params) {
  var snapshotId = String(params.snapshotId || "");
  var pid = Number(params.pid || 0);
  if (!snapshotId || !pid || pid <= 0) {
    return { bound: false, boundCount: 0, windowBound: false };
  }
  if (typeof $.AXIsProcessTrusted === "function" && !$.AXIsProcessTrusted()) {
    return { bound: false, boundCount: 0, windowBound: false, reason: "jxa_accessibility_untrusted" };
  }
  var appEl = createAppElement(pid, 0.7);
  var winEl = selectTargetWindow(appEl, params.windowTitle || "", params.wid || 0);
  if (!winEl) {
    return { bound: false, boundCount: 0, windowBound: false };
  }
  var winTitle = readStr(winEl, "AXTitle");
  var winBounds = readBounds(winEl);
  var hasModal = detectWindowModalState(appEl, winEl);
  var inputEls = Array.isArray(params.elements) ? params.elements : [];
  var maxNodes = Math.min(2000, Math.max(1200, inputEls.length * 4));
  var bindStartUptime = Number($.NSProcessInfo.processInfo.systemUptime || 0);
  var budgetSec = Number(params.budgetSec) > 0 ? Number(params.budgetSec) : 1.2;
  var walked = walkWindowPreorder(winEl, maxNodes, budgetSec);
  var nodes = walked.nodes;
  var incomplete = Boolean(walked.incomplete);

  var usedOrders = {};
  var lastOrder = -1;
  var boundElements = {};
  var boundCount = 0;

  for (var i = 0; i < inputEls.length; i++) {
    if (i > 0 && (i & 7) === 0 && (Number($.NSProcessInfo.processInfo.systemUptime || 0) - bindStartUptime) >= budgetSec) {
      incomplete = true;
      break;
    }
    var item = inputEls[i];
    var idxStr = String(item.index);
    var matched = null;

    if (idxStr === "0" && nodes.length > 0 && roleMatches(item.role, nodes[0])) {
      matched = nodes[0];
    }

    if (!matched && item.identifier) {
      for (var j = 0; j < nodes.length; j++) {
        var n1 = nodes[j];
        if (!usedOrders[n1.order] && n1.id === item.identifier && roleMatches(item.role, n1)) {
          matched = n1;
          break;
        }
      }
    }

    if (!matched) {
      var hint = extractPrimaryHint(item.rawText);
      if (hint || item.help) {
        // Prefer monotonic preorder progression first, then fallback to any unused matching node
        for (var pass = 0; pass < 2 && !matched; pass++) {
          var startAt = pass === 0 ? Math.max(0, lastOrder + 1) : 0;
          for (var k = startAt; k < nodes.length; k++) {
            var n2 = nodes[k];
            if (usedOrders[n2.order]) continue;
            if (roleMatches(item.role, n2) && labelMatches(hint, item.help, n2)) {
              matched = n2;
              break;
            }
          }
        }
      }
    }

    if (matched) {
      usedOrders[matched.order] = true;
      if (matched.order > lastOrder) lastOrder = matched.order;
      var elBounds = readBounds(matched.el);
      boundElements[idxStr] = {
        el: matched.el,
        axRole: matched.axRole,
        roleDesc: matched.roleDesc,
        id: matched.id,
        staticLabel: matched.staticLabel,
        isEditable: Boolean(EDITABLE_ROLES[matched.axRole] || item.isSecure),
        relX: elBounds && winBounds ? elBounds.x - winBounds.x : null,
        relY: elBounds && winBounds ? elBounds.y - winBounds.y : null,
        w: elBounds ? elBounds.w : null,
        h: elBounds ? elBounds.h : null
      };
      boundCount += 1;
    }
  }

  if (!retainedSnapshots[snapshotId]) {
    retainedOrder.push(snapshotId);
    while (retainedOrder.length > MAX_RETAINED_SNAPSHOTS) {
      var oldest = retainedOrder.shift();
      delete retainedSnapshots[oldest];
    }
  }

  retainedSnapshots[snapshotId] = {
    pid: pid,
    appEl: appEl,
    windowEl: winEl,
    windowTitle: winTitle || String(params.windowTitle || ""),
    windowBounds: winBounds,
    hasModal: hasModal,
    elements: boundElements
  };

  return {
    bound: true,
    windowBound: true,
    boundCount: boundCount,
    totalVisited: nodes.length,
    hasModal: hasModal,
    incomplete: incomplete
  };
}

function handleVerifyLiveRef(params) {
  var snapshotId = String(params.snapshotId || "");
  var idxStr = params.elementIndex !== undefined && params.elementIndex !== null ? String(params.elementIndex) : null;
  var requireBound = Boolean(params.requireBound);
  var snap = snapshotId ? retainedSnapshots[snapshotId] : null;
  if (!snap) {
    if (typeof $.AXIsProcessTrusted === "function" && !$.AXIsProcessTrusted()) {
      return {
        ok: false,
        skipped: "jxa_accessibility_untrusted",
        reason: "jxa_accessibility_untrusted",
        message: "JXA live AX verifier lacks Accessibility permission."
      };
    }
    return {
      ok: false,
      skipped: "snapshot_not_retained",
      reason: "snapshot_not_retained",
      message: "Snapshot " + snapshotId + " is no longer retained in live AX memory."
    };
  }
  if (params.expectedPid && snap.pid !== Number(params.expectedPid)) {
    return {
      ok: false,
      reason: "pid_mismatch",
      message: "Snapshot " + snapshotId + " belongs to PID " + snap.pid + ", expected " + params.expectedPid + "."
    };
  }

  // 1. Live Window liveness & asynchronous modal/title drift check
  if (snap.windowEl) {
    var winRoleRes = readAttrWithCode(snap.windowEl, "AXRole");
    if (winRoleRes.code === -25202 || !winRoleRes.val) {
      return {
        ok: false,
        reason: "window_destroyed_in_background",
        message: "Target window closed or recreated asynchronously after snapshot " + snapshotId + "."
      };
    }
    var liveWinTitle = readStr(snap.windowEl, "AXTitle");
    if (snap.windowTitle && liveWinTitle && liveWinTitle !== snap.windowTitle) {
      return {
        ok: false,
        reason: "window_changed_in_background",
        message: "Window title changed asynchronously ('" + snap.windowTitle + "' -> '" + liveWinTitle + "') after snapshot " + snapshotId + "."
      };
    }
    if (!snap.hasModal && detectWindowModalState(snap.appEl, snap.windowEl)) {
      return {
        ok: false,
        reason: "modal_sheet_appeared",
        message: "A modal dialog/sheet appeared asynchronously over the window after snapshot " + snapshotId + "."
      };
    }
  }

  if (idxStr === null) {
    return { ok: true };
  }
  if (!snap.elements || !snap.elements[idxStr]) {
    if (requireBound) {
      return {
        ok: false,
        skipped: "element_not_bound",
        reason: "element_not_bound",
        message: "Element @" + snapshotId + ":" + idxStr + " is not affirmatively bound in live AX memory."
      };
    }
    return { ok: true, skipped: "element_not_bound" };
  }

  var entry = snap.elements[idxStr];
  var roleRes = readAttrWithCode(entry.el, "AXRole");
  if (roleRes.code === -25202 || !roleRes.val) {
    return {
      ok: false,
      reason: "element_destroyed_in_background",
      message: "Element @" + snapshotId + ":" + idxStr + " was destroyed or unmounted asynchronously in the background."
    };
  }

  var liveAxRole = String(ObjC.unwrap(roleRes.val) || "");
  if (entry.axRole && liveAxRole && liveAxRole !== entry.axRole) {
    return {
      ok: false,
      reason: "element_mutated_in_background",
      message: "Element @" + snapshotId + ":" + idxStr + " changed role ('" + entry.axRole + "' -> '" + liveAxRole + "') in the background."
    };
  }

  // Verify element is still attached to a window (for non-window controls)
  if (liveAxRole !== "AXWindow") {
    var parentCheck = readAttrWithCode(entry.el, "AXParent");
    if (parentCheck.code === -25202 || !parentCheck.val) {
      return {
        ok: false,
        reason: "element_destroyed_in_background",
        message: "Element @" + snapshotId + ":" + idxStr + " detached from parent view in the background."
      };
    }
  }

  var liveId = readStr(entry.el, "AXIdentifier") || readStr(entry.el, "AXDOMIdentifier");
  if (entry.id && liveId !== entry.id) {
    return {
      ok: false,
      reason: "element_mutated_in_background",
      message: "Element @" + snapshotId + ":" + idxStr + " identifier changed ('" + entry.id + "' -> '" + liveId + "') in the background."
    };
  }

  if (!entry.isEditable && !entry.id && entry.staticLabel) {
    var liveLabel = readStr(entry.el, "AXTitle") || readStr(entry.el, "AXDescription");
    if (liveLabel && liveLabel !== entry.staticLabel) {
      return {
        ok: false,
        reason: "element_mutated_in_background",
        message: "Element @" + snapshotId + ":" + idxStr + " label changed ('" + entry.staticLabel + "' -> '" + liveLabel + "') in the background."
      };
    }
  }

  // Geometry visibility & window-relative layout shift check
  if (entry.w !== null && entry.h !== null && entry.w > 0 && entry.h > 0) {
    var liveElBounds = readBounds(entry.el);
    var liveWinBounds = snap.windowEl ? readBounds(snap.windowEl) : null;
    if (liveElBounds) {
      if (liveElBounds.w <= 0.5 || liveElBounds.h <= 0.5) {
        return {
          ok: false,
          reason: "element_hidden_in_background",
          message: "Element @" + snapshotId + ":" + idxStr + " collapsed to zero size in the background."
        };
      }
      if (liveWinBounds && entry.relX !== null && entry.relY !== null) {
        var oldCenterX = entry.relX + entry.w * 0.5;
        var oldCenterY = entry.relY + entry.h * 0.5;
        var newCenterX = (liveElBounds.x - liveWinBounds.x) + liveElBounds.w * 0.5;
        var newCenterY = (liveElBounds.y - liveWinBounds.y) + liveElBounds.h * 0.5;
        var maxDriftX = Math.max(16, entry.w * 0.55);
        var maxDriftY = Math.max(16, entry.h * 0.55);
        if (Math.abs(newCenterX - oldCenterX) > maxDriftX || Math.abs(newCenterY - oldCenterY) > maxDriftY) {
          return {
            ok: false,
            moved: true,
            reason: "element_moved_in_background",
            message: "Element @" + snapshotId + ":" + idxStr + " shifted position inside the window asynchronously."
          };
        }
      }
    }
  }

  return { ok: true };
}

function probeElementByMetaBounds(pid, appEl, winEl, cgWin, effWid, preferredTitle, elementMeta, hint, expectedWindowSize) {
  var b = elementMeta && elementMeta.bounds ? elementMeta.bounds : null;
  if (
    !b ||
    !Number.isFinite(Number(b.x)) ||
    !Number.isFinite(Number(b.y)) ||
    !(Number(b.w) > 0) ||
    !(Number(b.h) > 0) ||
    typeof $.AXUIElementCopyElementAtPosition !== "function"
  ) {
    return null;
  }
  var metaWid = Number(elementMeta.windowId || 0);
  if (metaWid > 0 && effWid > 0 && metaWid !== effWid) {
    return null;
  }

  var probeWin = cgWin && cgWin.w > 0 && cgWin.h > 0 ? cgWin : null;
  if (!probeWin) {
    var wAxBounds = winEl ? readBounds(winEl) : null;
    var cgCand = pid > 0
      ? resolveTargetCgWindow(pid, preferredTitle || "", effWid || null, null, wAxBounds)
      : null;
    if (cgCand && cgCand.w > 0 && cgCand.h > 0) {
      probeWin = cgCand;
    } else if (wAxBounds && wAxBounds.w > 0 && wAxBounds.h > 0) {
      probeWin = {
        wid: effWid || (winEl ? getAxWindowId(winEl) : 0) || 0,
        title: (winEl ? readStr(winEl, "AXTitle") : "") || preferredTitle || "",
        x: wAxBounds.x,
        y: wAxBounds.y,
        w: wAxBounds.w,
        h: wAxBounds.h
      };
    }
  }
  if (!probeWin || !(probeWin.w > 0) || !(probeWin.h > 0)) {
    return null;
  }
  if (expectedWindowSize && typeof expectedWindowSize === "object") {
    var expW = Number(expectedWindowSize.width || expectedWindowSize.w || 0);
    var expH = Number(expectedWindowSize.height || expectedWindowSize.h || 0);
    if ((expW > 0 && Math.abs(probeWin.w - expW) > 4) || (expH > 0 && Math.abs(probeWin.h - expH) > 4)) {
      return null;
    }
  }

  var targetLocal = { x: Number(b.x) + Number(b.w) / 2, y: Number(b.y) + Number(b.h) / 2 };
  if (targetLocal.x < 0 || targetLocal.y < 0 || targetLocal.x > probeWin.w + 1 || targetLocal.y > probeWin.h + 1) {
    return null;
  }

  var targetWid = effWid || probeWin.wid || 0;
  var probedRes = probeElementAtWindowLocalPoint(
    appEl,
    probeWin,
    winEl,
    targetLocal,
    Boolean(targetWid > 0 && hasAxGetWindowFn)
  );
  if (!probedRes.hitEl) {
    return null;
  }

  var originX = probedRes.matchedOrigin
    ? probedRes.matchedOrigin.x
    : (probedRes.xform && probedRes.xform.verified ? probedRes.xform.axWinBounds.x : probeWin.x);
  var originY = probedRes.matchedOrigin
    ? probedRes.matchedOrigin.y
    : (probedRes.xform && probedRes.xform.verified ? probedRes.xform.axWinBounds.y : probeWin.y);

  var cur = probedRes.hitEl;
  for (var hops = 0; cur && hops <= 3; hops++) {
    var role = readStr(cur, "AXRole");
    if (role === "AXWindow" || role === "AXApplication" || role === "AXScrollArea" || role === "AXWebArea") {
      break;
    }
    var cOwned = verifyElementWindowOwnership(cur, probedRes.hitAxWinEl || winEl, targetWid);
    var widOk = cOwned.ok && (!(targetWid > 0 && hasAxGetWindowFn) || cOwned.effectiveWid === targetWid);
    if (!widOk) {
      break;
    }
    var curInfo = {
      axRole: role,
      roleDesc: readStr(cur, "AXRoleDescription"),
      id: readStr(cur, "AXIdentifier") || readStr(cur, "AXDOMIdentifier"),
      title: readStr(cur, "AXTitle"),
      desc: readStr(cur, "AXDescription"),
      help: readStr(cur, "AXHelp")
    };
    var idOk = !elementMeta.identifier || curInfo.id === elementMeta.identifier;
    var lblOk = (!hint && !elementMeta.help) || labelMatches(hint, elementMeta.help, curInfo);
    if (roleMatches(elementMeta.role, curInfo) && idOk && lblOk) {
      var cb = readBounds(cur);
      if (
        cb &&
        cb.w > 0 &&
        cb.h > 0 &&
        !(cb.w > probeWin.w * 0.85 && cb.h > probeWin.h * 0.85) &&
        cb.w <= Math.max(Number(b.w) * 3, Number(b.w) + 40) &&
        cb.h <= Math.max(Number(b.h) * 3, Number(b.h) + 40)
      ) {
        var liveCx = cb.x + cb.w / 2 - originX;
        var liveCy = cb.y + cb.h / 2 - originY;
        var tolX = Math.max(24, Number(b.w) * 0.75);
        var tolY = Math.max(24, Number(b.h) * 0.75);
        if (Math.abs(liveCx - targetLocal.x) <= tolX && Math.abs(liveCy - targetLocal.y) <= tolY) {
          return { el: cur, winEl: cOwned.ownerWin || winEl };
        }
      }
    }
    cur = readAttr(cur, "AXParent");
  }
  return null;
}

function resolveElementHandle(pid, snapshotId, elementIndex, elementMeta, preferredTitle, preferredWid, opts) {
  var cfg = opts || {};
  var effWid = Number(preferredWid || (elementMeta && elementMeta.windowId) || 0);
  if (snapshotId && elementIndex !== undefined && elementIndex !== null) {
    var snap = retainedSnapshots[String(snapshotId)];
    var bound = snap && snap.elements ? snap.elements[String(elementIndex)] : null;
    if (bound && bound.el && readAttrWithCode(bound.el, "AXRole").code === 0) {
      return { appEl: snap.appEl, winEl: snap.windowEl, el: bound.el };
    }
  }
  var appTimeout = Number(cfg.appTimeoutSec) > 0 ? Number(cfg.appTimeoutSec) : 0.5;
  var appEl = createAppElement(pid, appTimeout);
  var winEl = selectTargetWindow(appEl, preferredTitle || "", effWid);
  if (!winEl) return { appEl: appEl, winEl: null, el: null };
  if (effWid > 0 && hasAxGetWindowFn) {
    var actualWid = getAxWindowId(winEl);
    if (actualWid > 0 && actualWid !== effWid) {
      return { appEl: appEl, winEl: null, el: null };
    }
  }
  if (!elementMeta) return { appEl: appEl, winEl: winEl, el: null };

  var hint = extractPrimaryHint(elementMeta.rawText);
  var probedHit = probeElementByMetaBounds(
    pid,
    appEl,
    winEl,
    cfg.cgWin || null,
    effWid,
    preferredTitle,
    elementMeta,
    hint,
    cfg.expectedWindowSize || null
  );
  if (probedHit && probedHit.el) {
    return { appEl: appEl, winEl: probedHit.winEl || winEl, el: probedHit.el };
  }

  if (cfg.skipWalk === true || (!elementMeta.identifier && !hint && !elementMeta.help)) {
    return { appEl: appEl, winEl: winEl, el: null };
  }

  var maxWalkNodes = Number(cfg.maxWalkNodes) > 0 ? Number(cfg.maxWalkNodes) : 400;
  var walkBudgetSec = Number(cfg.walkBudgetSec) > 0 ? Number(cfg.walkBudgetSec) : 0.35;
  var walkedRes = walkWindowPreorder(winEl, maxWalkNodes, walkBudgetSec);
  var nodes = walkedRes.nodes;
  if (elementMeta.identifier) {
    for (var i = 0; i < nodes.length; i++) {
      if (nodes[i].id === elementMeta.identifier && roleMatches(elementMeta.role, nodes[i])) {
        return { appEl: appEl, winEl: winEl, el: nodes[i].el };
      }
    }
  }
  if (hint || elementMeta.help) {
    for (var j = 0; j < nodes.length; j++) {
      if (roleMatches(elementMeta.role, nodes[j]) && labelMatches(hint, elementMeta.help, nodes[j])) {
        return { appEl: appEl, winEl: winEl, el: nodes[j].el };
      }
    }
  }
  return { appEl: appEl, winEl: winEl, el: null };
}

function isElementOrDescendant(candidateEl, rootEl) {
  if (!candidateEl || !rootEl) return false;
  var cur = candidateEl;
  var hops = 0;
  while (cur && hops < 6) {
    hops += 1;
    try {
      if (Boolean(cur.isEqual(rootEl))) return true;
    } catch (e) {}
    cur = readAttr(cur, "AXParent");
  }
  return false;
}

function handleVerifyEditableFocus(params) {
  var pid = Number(params.pid || 0);
  if (!pid || pid <= 0) {
    return { editable: false, role: null, singleLine: false, reason: "invalid_pid" };
  }
  var appEl = createAppElement(pid, 0.5);
  var focused = readAttr(appEl, "AXFocusedUIElement");
  if (!focused) {
    return { editable: false, role: null, singleLine: false, reason: "no_focused_element" };
  }
  var role = readStr(focused, "AXRole");
  if (SAFE_INSERT_ROLES.indexOf(role) < 0) {
    return { editable: false, role: role || null, singleLine: false, reason: "non_editable_role" };
  }
  var subrole = readStr(focused, "AXSubrole");
  if (subrole === "AXSecureTextField") {
    return { editable: false, role: role, singleLine: true, reason: "secure_field" };
  }
  if (params.elementIndex !== undefined && params.elementIndex !== null) {
    var targetEl = null;
    if (params.snapshotId) {
      var snap = retainedSnapshots[String(params.snapshotId)];
      var bound = snap && snap.elements ? snap.elements[String(params.elementIndex)] : null;
      if (bound && bound.el && readAttrWithCode(bound.el, "AXRole").code === 0) {
        targetEl = bound.el;
      }
    }
    if (!targetEl && params.elementMeta && params.elementMeta.identifier) {
      var resolved = resolveElementHandle(
        pid,
        params.snapshotId,
        params.elementIndex,
        {
          identifier: params.elementMeta.identifier,
          role: params.elementMeta.role || "",
          windowId: params.elementMeta.windowId || null
        },
        params.windowTitle || "",
        params.wid || 0
      );
      if (resolved && resolved.el) {
        targetEl = resolved.el;
      }
    }
    if (!targetEl) {
      return {
        editable: false,
        role: role,
        singleLine: role !== "AXTextArea",
        reason: "target_not_bound"
      };
    }
    if (!isElementOrDescendant(focused, targetEl)) {
      return {
        editable: false,
        role: role,
        singleLine: role !== "AXTextArea",
        reason: "focus_on_different_element"
      };
    }
  }
  return {
    editable: true,
    role: role,
    singleLine: role !== "AXTextArea",
    reason: "ok"
  };
}

function handleInsertSelectedText(params) {
  var pid = Number(params.pid || 0);
  var text = String(params.text || "");
  if (!pid || pid <= 0 || !text.length) {
    return { delivered: false, verified: false, deliveryState: "not_sent", reason: "invalid_args" };
  }
  var runApp = $.NSRunningApplication.runningApplicationWithProcessIdentifier(pid);
  if (!runApp || runApp.isNil() || Boolean(runApp.terminated)) {
    return { delivered: false, verified: false, deliveryState: "not_sent", reason: "target_not_running" };
  }
  var expTok = params.expectedProcessToken ? String(params.expectedProcessToken) : "";
  if (expTok && !tokMatchStr(tokOfApp(runApp), expTok)) {
    return { delivered: false, verified: false, deliveryState: "not_sent", reason: "process_changed" };
  }
  var liveBid = runApp.bundleIdentifier && !runApp.bundleIdentifier.isNil()
    ? String(ObjC.unwrap(runApp.bundleIdentifier))
    : "";
  var expBid = params.expectedBundleId ? String(params.expectedBundleId) : "";
  if (expBid && liveBid && liveBid !== expBid) {
    return {
      delivered: false,
      verified: false,
      deliveryState: "not_sent",
      reason: "bundle_id_mismatch",
      bundleId: liveBid
    };
  }
  if (liveBid && TERMINAL_BUNDLE_ID_SET[liveBid] === true) {
    return {
      delivered: false,
      verified: false,
      deliveryState: "not_sent",
      reason: "terminal_app",
      bundleId: liveBid
    };
  }
  var appEl = createAppElement(pid, 0.75);
  var focusedOut = readAttrWithCode(appEl, "AXFocusedUIElement");
  if (focusedOut.code !== 0 || !focusedOut.val) {
    return {
      delivered: false,
      verified: false,
      deliveryState: "not_sent",
      reason: focusedOut.code === -25211 ? "ax_api_disabled" : "no_focused_element",
      code: focusedOut.code
    };
  }
  var focused = focusedOut.val;
  var role = readStr(focused, "AXRole");
  if (SAFE_INSERT_ROLES.indexOf(role) < 0) {
    return { delivered: false, verified: false, deliveryState: "not_sent", reason: "unsupported_role", role: role };
  }
  if (readStr(focused, "AXSubrole") === "AXSecureTextField") {
    return { delivered: false, verified: false, deliveryState: "not_sent", reason: "secure_field", role: role };
  }
  var reqWid = Number(params.wid || 0);
  if (reqWid > 0) {
    if (!hasAxGetWindowFn) {
      return { delivered: false, verified: false, deliveryState: "not_sent", reason: "focused_window_unproven" };
    }
    var fOwned = verifyElementWindowOwnership(focused, null, reqWid);
    if (fOwned.effectiveWid > 0 && fOwned.effectiveWid !== reqWid) {
      return {
        delivered: false,
        verified: false,
        deliveryState: "not_sent",
        reason: "focused_window_mismatch",
        wid: fOwned.effectiveWid
      };
    }
    if (!(fOwned.effectiveWid > 0)) {
      return { delivered: false, verified: false, deliveryState: "not_sent", reason: "focused_window_unproven" };
    }
  }
  var settableRef = Ref();
  var canSetErr = Number($.AXUIElementIsAttributeSettable(focused, $("AXSelectedText"), settableRef));
  if (canSetErr === -25201) {
    return { delivered: false, verified: false, deliveryState: "not_sent", reason: "ax_illegal_argument", code: canSetErr, role: role };
  }
  if (canSetErr === -25202) {
    return { delivered: false, verified: false, deliveryState: "not_sent", reason: "ax_invalid_ui_element", code: canSetErr, role: role };
  }
  if (canSetErr === -25211) {
    return { delivered: false, verified: false, deliveryState: "not_sent", reason: "ax_api_disabled", code: canSetErr, role: role };
  }
  if (canSetErr !== 0 || !settableRef[0]) {
    return { delivered: false, verified: false, deliveryState: "not_sent", reason: "not_settable", code: canSetErr, role: role };
  }
  var beforeRes = readAttrWithCode(focused, "AXValue");
  var hasBeforeVal = beforeRes.code === 0 && beforeRes.val !== null;
  var beforeVal = "";
  if (hasBeforeVal) {
    try {
      var rawBefore = ObjC.unwrap(beforeRes.val);
      if (rawBefore === undefined || rawBefore === null) {
        hasBeforeVal = false;
      } else {
        beforeVal = String(rawBefore);
      }
    } catch (eBefore) {
      hasBeforeVal = false;
    }
  }
  var focusedWinId = getAxWindowId(focused) || (Number(params.wid || 0) > 0 ? Number(params.wid) : 0);
  var guardRes = evaluateJxaSecurityPromptGuard({
    routeKind: "ax",
    pid: pid,
    windowId: focusedWinId
  });
  if (!guardRes.ok) {
    return guardRes;
  }
  var writeEntered = false;
  var setErr = 0;
  try {
    writeEntered = true;
    setErr = Number($.AXUIElementSetAttributeValue(focused, $("AXSelectedText"), $(text)));
  } catch (eWrite) {
    return {
      delivered: false,
      verified: false,
      deliveryState: writeEntered ? "sent_unknown" : "not_sent",
      reason: writeEntered ? "ax_set_exception" : "ax_prewrite_exception",
      role: role
    };
  }
  if (setErr === 0) {
    var verified = false;
    try {
      var afterRes = readAttrWithCode(focused, "AXValue");
      if (hasBeforeVal && afterRes.code === 0 && afterRes.val !== null) {
        var rawAfter = ObjC.unwrap(afterRes.val);
        if (rawAfter !== undefined && rawAfter !== null) {
          var afterVal = String(rawAfter);
          verified = afterVal !== beforeVal;
        }
      }
    } catch (eAfter) {
      verified = false;
    }
    return {
      delivered: true,
      verified: Boolean(verified),
      deliveryState: "delivered",
      reason: verified ? "ok" : "unverified"
    };
  }
  if (setErr === -25205) {
    return { delivered: false, verified: false, deliveryState: "not_sent", reason: "ax_attribute_unsupported", code: setErr, role: role };
  }
  if (setErr === -25208) {
    return { delivered: false, verified: false, deliveryState: "not_sent", reason: "ax_not_implemented", code: setErr, role: role };
  }
  if (setErr === -25201) {
    return { delivered: false, verified: false, deliveryState: "not_sent", reason: "ax_illegal_argument", code: setErr, role: role };
  }
  if (setErr === -25202) {
    return { delivered: false, verified: false, deliveryState: "not_sent", reason: "ax_invalid_ui_element", code: setErr, role: role };
  }
  if (setErr === -25211) {
    return { delivered: false, verified: false, deliveryState: "not_sent", reason: "ax_api_disabled", code: setErr, role: role };
  }
  return {
    delivered: false,
    verified: false,
    deliveryState: "sent_unknown",
    reason: setErr === -25200 ? "ax_failure" : (setErr === -25204 ? "ax_cannot_complete" : "ax_set_unknown_error"),
    code: setErr,
    role: role
  };
}

function findScrollBarFromElementOrWindow(resolved, barAttr, targetId) {
  // 1. Climb ancestors from target element if resolved (supports AXScrollArea, AXWebArea, AXTable, AXOutline, AXList, etc.)
  var cur = resolved.el;
  var hops = 0;
  while (cur && hops < 12) {
    hops += 1;
    var bar = readAttr(cur, barAttr);
    if (bar) return bar;
    cur = readAttr(cur, "AXParent");
  }
  // 2. Search target element descendants or window subtree
  var searchRoot = resolved.el || resolved.winEl;
  if (!searchRoot) return null;
  var queue = [searchRoot];
  var visits = 0;
  var fallbackBar = null;
  while (queue.length > 0 && visits < 200) {
    var node = queue.shift();
    visits += 1;
    var b = readAttr(node, barAttr);
    if (b) {
      if (!fallbackBar) fallbackBar = b;
      if (targetId && (readStr(node, "AXIdentifier") === targetId || readStr(node, "AXDOMIdentifier") === targetId)) {
        return b;
      }
      if (readStr(node, "AXRole") === "AXScrollArea" && !targetId) {
        return b;
      }
    }
    var ch = readAttr(node, "AXChildren");
    if (ch && ch.count) {
      var lim = Math.min(Number(ch.count), 40);
      for (var i = 0; i < lim; i++) queue.push(ch.objectAtIndex(i));
    }
  }
  if (fallbackBar || searchRoot === resolved.winEl || !resolved.winEl) return fallbackBar;
  return findScrollBarFromElementOrWindow({ el: null, winEl: resolved.winEl }, barAttr, targetId);
}

function handleScroll(params) {
  var pid = Number(params.pid || 0);
  if (!pid || pid <= 0) return { delivered: false, verified: false, reason: "invalid_pid" };
  var dir = String(params.direction || "down").toLowerCase();
  var isVertical = dir === "up" || dir === "down";
  var barAttr = isVertical ? "AXVerticalScrollBar" : "AXHorizontalScrollBar";
  var stepAction = dir === "down" || dir === "right" ? "AXIncrement" : "AXDecrement";
  var sign = dir === "down" || dir === "right" ? 1 : -1;
  var pageAmount = Math.max(0.1, Math.min(10, Number(params.pages) || 1));

  var resolved = resolveElementHandle(
    pid,
    params.snapshotId,
    params.elementIndex,
    params.elementMeta || null,
    params.windowTitle || "",
    params.wid || params.requiredWindowId || 0
  );
  var reqWid = Number(params.requiredWindowId || 0);
  var effScrollWid = Number(params.wid || 0);
  if (reqWid > 0) {
    if (!resolved.el && !resolved.winEl) {
      return { delivered: false, verified: false, deliveryState: "not_sent", reason: "WINDOW_ROUTE_UNPROVEN" };
    }
    var reqOwn = requireExactElementWindowOwnership(resolved.el, resolved.winEl || null, reqWid);
    if (!reqOwn.ok) {
      return { delivered: false, verified: false, deliveryState: "not_sent", reason: "WINDOW_ROUTE_UNPROVEN" };
    }
    effScrollWid = reqOwn.effectiveWid;
  } else if (Number(params.wid || 0) > 0 && (resolved.el || resolved.winEl) && hasAxGetWindowFn) {
    var scrollOwned = verifyElementWindowOwnership(resolved.el, resolved.winEl || null, params.wid);
    if (scrollOwned.effectiveWid > 0 && scrollOwned.effectiveWid !== Number(params.wid)) {
      return { delivered: false, verified: false, deliveryState: "not_sent", reason: "element_window_mismatch" };
    }
    if (scrollOwned.effectiveWid > 0) effScrollWid = scrollOwned.effectiveWid;
  }
  var bar = findScrollBarFromElementOrWindow(
    resolved,
    barAttr,
    params.elementMeta && params.elementMeta.identifier ? params.elementMeta.identifier : null
  );
  if (!bar) {
    return { delivered: false, verified: false, reason: "no_scrollbar" };
  }
  var scrollGuard = evaluateJxaSecurityPromptGuard({
    routeKind: "ax",
    pid: pid,
    windowId: effScrollWid > 0 ? effScrollWid : 0
  });
  if (!scrollGuard.ok) {
    return scrollGuard;
  }

` + AX_SCROLLBAR_PERFORM_JXA + String.raw`
  return performAxScrollOnBar(bar, sign, pageAmount, stepAction);
}

function handleContextMenu(params) {
  var pid = Number(params.pid || 0);
  if (!pid || pid <= 0) return { delivered: false, verified: false, reason: "invalid_pid" };
  var resolved = resolveElementHandle(
    pid,
    params.snapshotId,
    params.elementIndex,
    params.elementMeta || null,
    params.windowTitle || "",
    params.wid || params.requiredWindowId || 0
  );
  if (!resolved.el) {
    return { delivered: false, verified: false, reason: "element_not_found" };
  }
  var reqWid = Number(params.requiredWindowId || 0);
  var effMenuWid = Number(params.wid || 0);
  if (reqWid > 0) {
    var reqMenuOwn = requireExactElementWindowOwnership(resolved.el, resolved.winEl || null, reqWid);
    if (!reqMenuOwn.ok) {
      return { delivered: false, verified: false, deliveryState: "not_sent", reason: "WINDOW_ROUTE_UNPROVEN" };
    }
    effMenuWid = reqMenuOwn.effectiveWid;
  } else if (Number(params.wid || 0) > 0 && hasAxGetWindowFn) {
    var menuOwned = verifyElementWindowOwnership(resolved.el, resolved.winEl || null, params.wid);
    if (menuOwned.effectiveWid > 0 && menuOwned.effectiveWid !== Number(params.wid)) {
      return { delivered: false, verified: false, deliveryState: "not_sent", reason: "element_window_mismatch" };
    }
    if (menuOwned.effectiveWid > 0) effMenuWid = menuOwned.effectiveWid;
  }
  var actions = getActionNames(resolved.el);
  if (actions.indexOf("AXShowMenu") < 0) {
    return { delivered: false, verified: false, reason: "not_advertised" };
  }
  var menuGuard = evaluateJxaSecurityPromptGuard({
    routeKind: "ax",
    pid: pid,
    windowId: effMenuWid > 0 ? effMenuWid : 0
  });
  if (!menuGuard.ok) {
    return menuGuard;
  }
  var err = Number($.AXUIElementPerformAction(resolved.el, $("AXShowMenu")));
  return { delivered: err === 0, verified: err === 0, reason: err === 0 ? "ok" : "ax_error" };
}

function listVisiblePidCgWindows(pid, opts) {
  var includeSmallAndAux = Boolean(opts && opts.includeSmallAndAux);
  var cgRef = null;
  var cgList = [];
  try {
    var cgOpts =
      (typeof $.kCGWindowListOptionOnScreenOnly === "number" ? $.kCGWindowListOptionOnScreenOnly : 1) |
      (typeof $.kCGWindowListExcludeDesktopElements === "number"
        ? $.kCGWindowListExcludeDesktopElements
        : 16);
    cgRef = $.CGWindowListCopyWindowInfo(cgOpts, 0);
    if (cgRef) {
      cgList = ObjC.deepUnwrap(ObjC.castRefToObject(cgRef)) || [];
    }
  } catch (e) {
    cgList = [];
  } finally {
    if (cgRef) {
      try { $.CFRelease(cgRef); } catch (e2) {}
    }
  }

  var out = [];
  for (var i = 0; i < cgList.length; i++) {
    var w = cgList[i];
    if (Number(w.kCGWindowOwnerPID) !== pid) continue;
    if (w.kCGWindowIsOnscreen !== undefined && !w.kCGWindowIsOnscreen) continue;
    var layer = Number(w.kCGWindowLayer || 0);
    if (!includeSmallAndAux && layer !== 0) continue;
    var alpha = w.kCGWindowAlpha === undefined ? 1 : Number(w.kCGWindowAlpha);
    if (alpha <= 0.01) continue;
    var wb = w.kCGWindowBounds || {};
    var bw = Number(wb.Width || 0);
    var bh = Number(wb.Height || 0);
    if (bw <= 0 || bh <= 0) continue;
    if (!includeSmallAndAux && (bw < 120 || bh < 80)) continue;
    out.push({
      wid: Number(w.kCGWindowNumber || 0),
      layer: layer,
      title: String(w.kCGWindowName || ""),
      x: Number(wb.X || 0),
      y: Number(wb.Y || 0),
      w: bw,
      h: bh
    });
  }
  return out;
}

function resolveTargetCgWindow(pid, preferredTitle, explicitWid, explicitBounds, targetAxBounds) {
  var reqWid = explicitWid && Number(explicitWid) > 0 ? Number(explicitWid) : 0;
  var pidWindows = listVisiblePidCgWindows(pid, { includeSmallAndAux: reqWid > 0 });
  if (reqWid > 0) {
    for (var j = 0; j < pidWindows.length; j++) {
      if (pidWindows[j].wid === reqWid) {
        return pidWindows[j];
      }
    }
    return null;
  }

  var axBounds = targetAxBounds || null;
  var axTitle = preferredTitle ? String(preferredTitle) : "";
  if (!axBounds) {
    var appEl = createAppElement(pid, 0.75);
    var axWin = selectTargetWindow(appEl, axTitle, 0);
    if (axWin) {
      var b = readBounds(axWin);
      if (b && b.w >= 120 && b.h >= 80) {
        axBounds = b;
      }
      if (!axTitle) {
        axTitle = readStr(axWin, "AXTitle");
      }
    }
  }

  var exactTitleMatch = null;
  var suffixTitleMatch = null;
  var cleanAxTitle = stripBrowserTitleSuffix(axTitle);
  var bestLarge = null;
  var bestArea = 0;
  var firstValid = null;

  for (var i = 0; i < pidWindows.length; i++) {
    var candidate = pidWindows[i];
    if (!firstValid) firstValid = candidate;
    if (
      axBounds &&
      Math.abs(candidate.x - axBounds.x) <= 4 &&
      Math.abs(candidate.y - axBounds.y) <= 4 &&
      Math.abs(candidate.w - axBounds.w) <= 4 &&
      Math.abs(candidate.h - axBounds.h) <= 4
    ) {
      return candidate;
    }
    if (!exactTitleMatch && axTitle && candidate.title === axTitle) {
      exactTitleMatch = candidate;
    }
    if (!suffixTitleMatch && cleanAxTitle && stripBrowserTitleSuffix(candidate.title) === cleanAxTitle) {
      suffixTitleMatch = candidate;
    }
    if (candidate.w >= 300 && candidate.h >= 200) {
      var area = candidate.w * candidate.h;
      if (area > bestArea) {
        bestArea = area;
        bestLarge = candidate;
      }
    }
  }

  if (exactTitleMatch) return exactTitleMatch;
  if (suffixTitleMatch) return suffixTitleMatch;
  if (bestLarge) return bestLarge;
  if (firstValid) return firstValid;
  if (axBounds && axBounds.w > 0 && axBounds.h > 0) {
    return { wid: 0, title: axTitle || "", x: axBounds.x, y: axBounds.y, w: axBounds.w, h: axBounds.h };
  }
  return null;
}

function handleFocusedWindow(params) {
  var pid = Number(params.pid || 0);
  if (!pid || pid <= 0) return { wid: null, title: null, windowBounds: null, windowIds: [] };
  var pidWindows = listVisiblePidCgWindows(pid);
  var windowIds = [];
  for (var i = 0; i < pidWindows.length; i++) {
    if (pidWindows[i].wid > 0) windowIds.push(pidWindows[i].wid);
  }

  var axWin = null;
  var axBounds = null;
  var rawAxBounds = null;
  var axTitle = "";
  var axWid = 0;
  if (typeof $.AXIsProcessTrusted !== "function" || $.AXIsProcessTrusted()) {
    try {
      var appEl = createAppElement(pid, 0.45);
      axWin = readAttr(appEl, "AXFocusedWindow") || readAttr(appEl, "AXMainWindow");
      if (axWin) {
        axWid = getAxWindowId(axWin);
        rawAxBounds = readBounds(axWin);
        if (rawAxBounds && rawAxBounds.w >= 120 && rawAxBounds.h >= 80) {
          axBounds = rawAxBounds;
        }
        var t = readStr(axWin, "AXTitle");
        if (t) axTitle = t;
      }
    } catch (e) {}
  }

  if (axWid > 0) {
    for (var k = 0; k < pidWindows.length; k++) {
      var widCand = pidWindows[k];
      if (widCand.wid !== axWid) continue;
      if (axBounds && (Math.abs(widCand.w - axBounds.w) > 4 || Math.abs(widCand.h - axBounds.h) > 4)) {
        continue;
      }
      return {
        wid: widCand.wid,
        title: widCand.title || axTitle || null,
        windowBounds: { x: widCand.x, y: widCand.y, w: widCand.w, h: widCand.h },
        windowIds: windowIds
      };
    }
  }

  if (axBounds) {
    for (var j = 0; j < pidWindows.length; j++) {
      var cand = pidWindows[j];
      if (
        cand.wid > 0 &&
        Math.abs(cand.x - axBounds.x) <= 4 &&
        Math.abs(cand.y - axBounds.y) <= 4 &&
        Math.abs(cand.w - axBounds.w) <= 4 &&
        Math.abs(cand.h - axBounds.h) <= 4
      ) {
        return {
          wid: cand.wid,
          title: cand.title || axTitle || null,
          windowBounds: { x: cand.x, y: cand.y, w: cand.w, h: cand.h },
          windowIds: windowIds
        };
      }
    }
  }

  var focusedExcludedWindow = false;
  if (axWin && (axWid > 0 || (rawAxBounds && rawAxBounds.w > 0 && rawAxBounds.h > 0) || axTitle)) {
    focusedExcludedWindow = true;
    var allVisible = listVisiblePidCgWindows(pid, { includeSmallAndAux: true });
    for (var a = 0; a < allVisible.length; a++) {
      var extra = allVisible[a];
      var matchWid = axWid > 0 && extra.wid === axWid;
      var matchBounds =
        rawAxBounds &&
        rawAxBounds.w > 0 &&
        rawAxBounds.h > 0 &&
        Math.abs(extra.x - rawAxBounds.x) <= 4 &&
        Math.abs(extra.y - rawAxBounds.y) <= 4 &&
        Math.abs(extra.w - rawAxBounds.w) <= 4 &&
        Math.abs(extra.h - rawAxBounds.h) <= 4;
      if ((matchWid || matchBounds) && extra.wid > 0 && windowIds.indexOf(extra.wid) < 0) {
        windowIds.push(extra.wid);
      }
    }
  }

  var hasAuxOnScreenWindows = false;
  var soleWin = null;
  if (!focusedExcludedWindow && pidWindows.length === 1) {
    var allOnScreen = listVisiblePidCgWindows(pid, { includeSmallAndAux: true });
    for (var auxIdx = 0; auxIdx < allOnScreen.length; auxIdx++) {
      var aw = allOnScreen[auxIdx];
      if (aw.wid === pidWindows[0].wid) continue;
      if (aw.layer >= 0 && aw.layer < 25 && aw.w >= 40 && aw.h >= 30) {
        hasAuxOnScreenWindows = true;
        break;
      }
    }
    if (!hasAuxOnScreenWindows) {
      soleWin = pidWindows[0];
    }
  }

  return {
    wid: null,
    title: axTitle || (soleWin && soleWin.title ? soleWin.title : null),
    windowBounds: soleWin
      ? { x: soleWin.x, y: soleWin.y, w: soleWin.w, h: soleWin.h }
      : null,
    windowIds: windowIds,
    ...(focusedExcludedWindow ? { focusedExcludedWindow: true } : {}),
    ...(hasAuxOnScreenWindows ? { hasAuxOnScreenWindows: true } : {})
  };
}

function isJxaEventPostTrusted() {
  return typeof $.AXIsProcessTrusted === "function" && Boolean($.AXIsProcessTrusted());
}

function postSkyLightOrPidEvent(ev, pid, wid, localX, localY, useSkyLight, clickState, cgBtn, syntheticTag) {
  stampSyntheticUserData(ev, syntheticTag);
  if (useSkyLight) {
    var seq = ++windowEventSeq;
    $.SLEventSetIntegerValueField(ev, 0, seq);
    if (clickState !== undefined && clickState !== null) {
      $.SLEventSetIntegerValueField(ev, 1, clickState);
      $.SLEventSetIntegerValueField(ev, 3, cgBtn);
      $.SLEventSetIntegerValueField(ev, 7, 3);
    }
    $.SLEventSetIntegerValueField(ev, 40, pid);
    $.SLEventSetIntegerValueField(ev, 51, wid);
    $.SLEventSetIntegerValueField(ev, 91, wid);
    $.SLEventSetIntegerValueField(ev, 92, wid);
    $.CGEventSetWindowLocation(ev, localX, localY);
    $.SLEventPostToPid(pid, ev);
  } else {
    $.CGEventPostToPid(pid, ev);
  }
}

function handleWindowScroll(params) {
  var pid = Number(params.pid || 0);
  if (!pid || pid <= 0) return { delivered: false, verified: false, deliveryState: "not_sent", reason: "invalid_pid" };
  if (!hasScrollWheel2Fn) {
    return { delivered: false, verified: false, deliveryState: "not_sent", reason: "scroll_wheel_unavailable" };
  }

  var reqWid = Number(params.requiredWindowId || 0);
  var win = resolveTargetCgWindow(
    pid,
    params.windowTitle || "",
    reqWid > 0 ? reqWid : (params.wid || null),
    params.windowBounds || null,
    null
  );
  if (!win || win.w <= 0 || win.h <= 0) {
    return { delivered: false, verified: false, deliveryState: "not_sent", reason: "window_not_found" };
  }
  if (reqWid > 0 && win.wid !== reqWid) {
    return { delivered: false, verified: false, deliveryState: "not_sent", reason: "WINDOW_ROUTE_UNPROVEN", wid: win.wid };
  }

  var useSkyLight = Boolean(hasSkyLightWindowPost && win.wid > 0);
  if (!useSkyLight && (reqWid > 0 || params.allowAppPostFallback !== true)) {
    return {
      delivered: false,
      verified: false,
      deliveryState: "not_sent",
      method: null,
      reason: reqWid > 0
        ? "WINDOW_ROUTE_UNPROVEN"
        : (!hasSkyLightWindowPost ? "skylight_unavailable" : "window_id_unavailable")
    };
  }
  if (!isJxaEventPostTrusted()) {
    return {
      delivered: false,
      verified: false,
      deliveryState: "not_sent",
      method: null,
      reason: "jxa_accessibility_untrusted",
      wid: win.wid
    };
  }

  var localX = win.w * 0.5;
  var localY = win.h * 0.55;
  if (
    params.localPoint &&
    typeof params.localPoint === "object" &&
    Number.isFinite(Number(params.localPoint.x)) &&
    Number.isFinite(Number(params.localPoint.y))
  ) {
    localX = Number(params.localPoint.x);
    localY = Number(params.localPoint.y);
    if (localX < 0 || localY < 0 || localX > win.w + 1 || localY > win.h + 1) {
      return { delivered: false, verified: false, deliveryState: "not_sent", reason: "out_of_bounds" };
    }
  }
  var screenX = win.x + localX;
  var screenY = win.y + localY;
  var wScrollGuard = evaluateJxaSecurityPromptGuard({
    routeKind: "window_scroll",
    pid: pid,
    windowId: win.wid,
    pointPt: { x: screenX, y: screenY }
  });
  if (!wScrollGuard.ok) {
    return wScrollGuard;
  }
  var scrollProcessToken = getJxaProcessToken(pid);
  if (!scrollProcessToken) return { delivered: false, deliveryState: "not_sent", reason: "PROCESS_IDENTITY_UNPROVEN" };
  if (params.expectedProcessToken && !sameProcessTokenLoose(params.expectedProcessToken, scrollProcessToken, pid)) {
    return { delivered: false, deliveryState: "not_sent", reason: "PROCESS_TOKEN_MISMATCH" };
  }

  var dir = String(params.direction || "down").toLowerCase();
  var isVertical = dir === "up" || dir === "down" || (dir !== "left" && dir !== "right");
  var totalDy = 0;
  var totalDx = 0;
  var explicitDelta =
    (params.deltaY !== null && params.deltaY !== undefined && Number.isFinite(Number(params.deltaY))) ||
    (params.deltaX !== null && params.deltaX !== undefined && Number.isFinite(Number(params.deltaX)));
  if (explicitDelta) {
    totalDy = params.deltaY !== null && params.deltaY !== undefined ? Math.round(Number(params.deltaY)) : 0;
    totalDx = params.deltaX !== null && params.deltaX !== undefined ? Math.round(Number(params.deltaX)) : 0;
    isVertical = Math.abs(totalDy) >= Math.abs(totalDx);
  } else {
    var pageAmount = Math.max(0.1, Math.min(3, Number(params.pages) || 0.7));
    var mag = Math.max(120, Math.min(2400, Math.round((isVertical ? win.h : win.w) * 0.65 * pageAmount)));
    if (dir === "down") totalDy = -mag;
    else if (dir === "up") totalDy = mag;
    else if (dir === "right") totalDx = -mag;
    else totalDx = mag;
  }

  var defaultSteps = explicitDelta ? 1 : 4;
  var steps = Math.max(1, Math.min(8, Math.round(Number(params.steps) || defaultSteps)));

  var anyPosted = false;
  var postedSteps = 0;
  var sentDy = 0;
  var sentDx = 0;
  var actualDy = 0;
  var actualDx = 0;

  function postWheel(dy, dx) {
    var src = null;
    var ev = null;
    try {
      src = $.CGEventSourceCreate(0);
      ev = $.CGEventCreateScrollWheelEvent2(src, 0, isVertical && dx === 0 ? 1 : 2, dy, dx, 0);
      if (!src || !ev) return false;
      var ns = Math.floor($.NSProcessInfo.processInfo.systemUptime * 1e9);
      $.CGEventSetTimestamp(ev, ns);
      if (hasSetLocationFn) {
        $.CGEventSetLocation(ev, { x: screenX, y: screenY });
      }
      anyPosted = true;
      postedSteps += 1;
      actualDy += dy;
      actualDx += dx;
      postSkyLightOrPidEvent(ev, pid, win.wid, localX, localY, useSkyLight, null, null, params.syntheticTag);
      return true;
    } finally {
      if (ev) { try { $.CFRelease(ev); } catch (e1) {} }
      if (src) { try { $.CFRelease(src); } catch (e2) {} }
    }
  }

  try {
    var moveSrc = null;
    var moveEv = null;
    try {
      moveSrc = $.CGEventSourceCreate(0);
      moveEv = $.CGEventCreateMouseEvent(moveSrc, 5, { x: screenX, y: screenY }, 0);
      if (moveSrc && moveEv) {
        var mNs = Math.floor($.NSProcessInfo.processInfo.systemUptime * 1e9);
        $.CGEventSetTimestamp(moveEv, mNs);
        anyPosted = true;
        postSkyLightOrPidEvent(moveEv, pid, win.wid, localX, localY, useSkyLight, null, null, params.syntheticTag);
      }
    } finally {
      if (moveEv) { try { $.CFRelease(moveEv); } catch (e3) {} }
      if (moveSrc) { try { $.CFRelease(moveSrc); } catch (e4) {} }
    }

    for (var i = 0; i < steps; i++) {
      var stepWin = resolveTargetCgWindow(pid, params.windowTitle || "", win.wid, null, null);
      var stepGuard = evaluateJxaSecurityPromptGuard({ routeKind: "window_scroll", pid: pid, windowId: win.wid, pointPt: { x: screenX, y: screenY } });
      if (!stepWin || stepWin.wid !== win.wid || !sameProcessTokenLoose(scrollProcessToken, getJxaProcessToken(pid), pid) || !stepGuard.ok) {
        return { delivered: false, verified: false, deliveryState: anyPosted ? "sent_unknown" : "not_sent", fatal: true, code: stepGuard.code || "WINDOW_ROUTE_UNPROVEN", reason: stepGuard.reason || "WINDOW_ROUTE_UNPROVEN", securityPrompt: stepGuard.securityPrompt };
      }
      var stepDy = i === steps - 1 ? totalDy - sentDy : Math.round(totalDy / steps);
      var stepDx = i === steps - 1 ? totalDx - sentDx : Math.round(totalDx / steps);
      sentDy += stepDy;
      sentDx += stepDx;
      postWheel(stepDy, stepDx);
      if (i + 1 < steps) $.NSThread.sleepForTimeInterval(0.015);
    }
  } catch (scrollErr) {
    return {
      delivered: false,
      verified: false,
      deliveryState: anyPosted || postedSteps > 0 ? "sent_unknown" : "not_sent",
      method: useSkyLight ? "window_post_scroll" : "app_post_scroll",
      wid: win.wid,
      localX: Number(localX.toFixed(2)),
      localY: Number(localY.toFixed(2)),
      deltaY: actualDy,
      deltaX: actualDx,
      reason: "scroll_post_exception"
    };
  }

  var partialScroll = (anyPosted && postedSteps === 0) || (postedSteps > 0 && postedSteps < steps);
  return {
    delivered: postedSteps === steps,
    verified: false,
    deliveryState: postedSteps === steps ? "delivered" : partialScroll ? "sent_unknown" : "not_sent",
    method: useSkyLight ? "window_post_scroll" : "app_post_scroll",
    wid: win.wid,
    localX: Number(localX.toFixed(2)),
    localY: Number(localY.toFixed(2)),
    deltaY: actualDy,
    deltaX: actualDx,
    reason: postedSteps === steps ? "ok" : partialScroll ? "partial_scroll_post" : "event_create_failed"
  };
}

function getAxWindowId(el) {
  if (!el || !hasAxGetWindowFn) return 0;
  try {
    var out = Ref("unsigned int");
    if (Number($._AXUIElementGetWindow(el, out)) === 0) {
      var wid = Number(out[0] || 0);
      return wid > 0 ? wid : 0;
    }
  } catch (e) {}
  return 0;
}

function findExactWindowElementByWid(appEl, reqWid) {
  if (!(reqWid > 0)) return { winEl: null, axReadError: false };
  var focusedWin = readAttr(appEl, "AXFocusedWindow");
  if (focusedWin && getAxWindowId(focusedWin) === reqWid) {
    return { winEl: focusedWin, axReadError: false };
  }
  var mainWin = readAttr(appEl, "AXMainWindow");
  if (mainWin && getAxWindowId(mainWin) === reqWid) {
    return { winEl: mainWin, axReadError: false };
  }
  var winsRes = readAttrWithCode(appEl, "AXWindows");
  if (winsRes.code !== 0 || !winsRes.val) {
    var unexpected = winsRes.code !== -25205 && winsRes.code !== -25208 && winsRes.code !== -25212;
    return { winEl: null, axReadError: unexpected };
  }
  var count = winsRes.val.count ? Number(winsRes.val.count) : 0;
  for (var i = 0; i < count; i++) {
    var cand = winsRes.val.objectAtIndex(i);
    if (getAxWindowId(cand) === reqWid) {
      return { winEl: cand, axReadError: false };
    }
  }
  return { winEl: null, axReadError: false };
}

function isObserveSecureField(axRole, roleDesc, subrole) {
  if (axRole === "AXSecureTextField" || subrole === "AXSecureTextField") return true;
  var combo = String(axRole || "") + " " + String(roleDesc || "") + " " + String(subrole || "");
  return /SecureTextField|secure\s+text\s+field|password|安全文本|密码/i.test(combo);
}

function isObserveNonFatalAxCode(code) {
  return code === 0 || code === -25205 || code === -25208 || code === -25212;
}

function handleObserveWindow(params) {
  var pid = Number(params.pid || 0);
  var reqWid = Number(params.wid || params.windowId || 0);
  var expectedToken = params.processToken ? String(params.processToken) : null;
  var expectedBundle = params.bundleId ? String(params.bundleId).trim().toLowerCase() : null;
  var maxNodes = Math.max(1, Math.min(2000, Number(params.maxNodes) || 800));
  var maxObservations = Math.max(1, Math.min(1000, Number(params.maxObservations) || 500));
  var budgetSec = Math.max(0.05, Math.min(2.0, (Number(params.budgetMs) || 450) / 1000));
  var maxBytes = 240 * 1024;
  var reasonMap = {};
  var orderedReasons = [
    "node_limit",
    "time_limit",
    "row_limit",
    "byte_limit",
    "ax_read_error",
    "window_mismatch",
    "process_changed",
    "unrealized_content",
    "untrusted_source",
  ];
  function buildReasons() {
    var out = [];
    for (var ri = 0; ri < orderedReasons.length; ri++) {
      if (reasonMap[orderedReasons[ri]]) out.push(orderedReasons[ri]);
    }
    return out;
  }

  var preIdent = pid > 0 ? resolveJxaPidIdentity(pid) : { alive: false, bundleId: null, processToken: null };
  var outTarget = {
    bundleId: preIdent.bundleId || null,
    pid: preIdent.alive && pid > 0 ? pid : null,
    processToken: preIdent.processToken || null,
    windowId: null,
  };

  if (typeof $.AXIsProcessTrusted === "function" && !$.AXIsProcessTrusted()) {
    reasonMap.untrusted_source = true;
    return {
      target: outTarget,
      title: null,
      source: "native_ax",
      sourceTrusted: false,
      walk_complete: false,
      elements_complete: false,
      observations_truncated: false,
      elements: [],
      incompleteReasons: buildReasons(),
    };
  }

  if (
    !(pid > 0) ||
    !preIdent.alive ||
    (expectedToken && !sameProcessTokenLoose(expectedToken, preIdent.processToken, pid))
  ) {
    reasonMap.process_changed = true;
    return {
      target: outTarget,
      title: null,
      source: "native_ax",
      sourceTrusted: true,
      walk_complete: false,
      elements_complete: false,
      observations_truncated: false,
      elements: [],
      incompleteReasons: buildReasons(),
    };
  }

  var preBundle =
    preIdent.alive && preIdent.bundleId ? String(preIdent.bundleId).trim().toLowerCase() : "";
  if (
    !(reqWid > 0) ||
    (expectedBundle && (!preBundle || preBundle !== expectedBundle))
  ) {
    reasonMap.window_mismatch = true;
    return {
      target: outTarget,
      title: null,
      source: "native_ax",
      sourceTrusted: true,
      walk_complete: false,
      elements_complete: false,
      observations_truncated: false,
      elements: [],
      incompleteReasons: buildReasons(),
    };
  }

  var appEl = createAppElement(pid, Math.min(0.75, Math.max(0.25, budgetSec)));
  var foundWin = findExactWindowElementByWid(appEl, reqWid);
  if (foundWin.axReadError) {
    reasonMap.ax_read_error = true;
  }
  if (!foundWin.winEl) {
    reasonMap.window_mismatch = true;
    return {
      target: outTarget,
      title: null,
      source: "native_ax",
      sourceTrusted: true,
      walk_complete: false,
      elements_complete: false,
      observations_truncated: false,
      elements: [],
      incompleteReasons: buildReasons(),
    };
  }

  var winEl = foundWin.winEl;
  var titleRes = readAttrWithCode(winEl, "AXTitle");
  if (!isObserveNonFatalAxCode(titleRes.code)) {
    reasonMap.ax_read_error = true;
  }
  var winTitle = "";
  if (titleRes.code === 0 && titleRes.val) {
    try {
      var uTitle = ObjC.unwrap(titleRes.val);
      if (uTitle !== undefined && uTitle !== null) winTitle = String(uTitle);
    } catch (e) {}
  }

  var observations = [];
  var elements = [];
  var observationsTruncated = false;
  var elementsTruncated = false;
  var byteCount = 256;
  var visited = 0;
  var startUptime = Number($.NSProcessInfo.processInfo.systemUptime || 0);
  var stack = [{ el: winEl, inWebArea: false }];

  function readObserveStr(el, attrName) {
    var r = readAttrWithCode(el, attrName);
    if (!isObserveNonFatalAxCode(r.code)) {
      reasonMap.ax_read_error = true;
    }
    if (r.code !== 0 || !r.val) return "";
    try {
      var raw = ObjC.unwrap(r.val);
      return raw === undefined || raw === null ? "" : String(raw);
    } catch (e) {
      return "";
    }
  }

  function pushObservationRow(row) {
    var est = JSON.stringify(row).length + 2;
    if (observations.length >= maxObservations) {
      observationsTruncated = true;
      reasonMap.row_limit = true;
      return false;
    }
    if (byteCount + est > maxBytes) {
      observationsTruncated = true;
      reasonMap.byte_limit = true;
      return false;
    }
    byteCount += est;
    observations.push(row);
    return true;
  }

  function pushElementRow(row) {
    var est = JSON.stringify(row).length + 2;
    if (byteCount + est > maxBytes) {
      elementsTruncated = true;
      reasonMap.byte_limit = true;
      return false;
    }
    byteCount += est;
    elements.push(row);
    return true;
  }

  while (stack.length > 0 && visited < maxNodes) {
    if (visited > 0 && (visited & 7) === 0) {
      var elapsed = Number($.NSProcessInfo.processInfo.systemUptime || 0) - startUptime;
      if (elapsed >= budgetSec) {
        reasonMap.time_limit = true;
        break;
      }
    }
    var curNode = stack.pop();
    var cur = curNode.el;
    visited += 1;

    var axRole = readObserveStr(cur, "AXRole");
    var inWebArea = Boolean(curNode.inWebArea) || axRole === "AXWebArea";
    var roleDesc = readObserveStr(cur, "AXRoleDescription");
    var subrole = readObserveStr(cur, "AXSubrole");
    var title = readObserveStr(cur, "AXTitle");
    var desc = readObserveStr(cur, "AXDescription");
    var help = readObserveStr(cur, "AXHelp");
    var ident = readObserveStr(cur, "AXIdentifier") || readObserveStr(cur, "AXDOMIdentifier");
    var isSecure = isObserveSecureField(axRole, roleDesc, subrole);
    var enabledVal = null;
    var enabledRes = readAttrWithCode(cur, "AXEnabled");
    if (enabledRes.code === 0 && enabledRes.val) {
      try { enabledVal = Boolean(ObjC.unwrap(enabledRes.val)); } catch (e) {}
    }

    var valueStr = "";
    if (!isSecure) {
      var valRes = readAttrWithCode(cur, "AXValue");
      if (valRes.code === 0 && valRes.val) {
        try {
          var rawVal = ObjC.unwrap(valRes.val);
          if (typeof rawVal === "string" || typeof rawVal === "number" || typeof rawVal === "boolean") {
            valueStr = String(rawVal);
          }
        } catch (e) {}
      }
    }

    if (axRole === "AXWebArea") {
      reasonMap.unrealized_content = true;
    } else if (axRole === "AXTable" || axRole === "AXOutline" || axRole === "AXList" || axRole === "AXCollectionView") {
      var rowsAttr = readAttrWithCode(cur, "AXRows");
      var visRowsAttr = readAttrWithCode(cur, "AXVisibleRows");
      var rowCount = rowsAttr.code === 0 && rowsAttr.val && rowsAttr.val.count ? Number(rowsAttr.val.count) : 0;
      var visCount = visRowsAttr.code === 0 && visRowsAttr.val && visRowsAttr.val.count ? Number(visRowsAttr.val.count) : 0;
      if (rowCount > visCount && visCount >= 0) {
        reasonMap.unrealized_content = true;
      }
    }

    if (isSecure) {
      pushObservationRow({
        kind: "redacted",
        role: axRole || "AXSecureTextField",
        redacted: true,
        ...(title ? { title: title } : {}),
        ...(desc ? { description: desc } : {}),
      });
      pushElementRow({
        role: axRole || "AXSecureTextField",
        redacted: true,
        ...(inWebArea ? { webSurface: true } : {}),
        ...(title ? { title: title } : {}),
        ...(desc ? { description: desc } : {}),
        ...(ident ? { identifier: ident } : {}),
        ...(enabledVal !== null ? { enabled: enabledVal } : {}),
      });
    } else {
      var labelText = title || desc || valueStr || help || "";
      if (axRole !== "AXWindow" && (axRole === "AXStaticText" || labelText)) {
        var obsKind = inWebArea ? "web_text" : axRole === "AXStaticText" ? "text" : "control";
        pushObservationRow({
          kind: obsKind,
          role: axRole || "AXUnknown",
          ...(labelText ? { text: labelText } : {}),
          ...(title ? { title: title } : {}),
          ...(desc ? { description: desc } : {}),
          ...(valueStr ? { value: valueStr } : {}),
          ...(ident ? { identifier: ident } : {}),
        });
      }
      if (axRole && axRole !== "AXWindow" && axRole !== "AXStaticText" && (ident || title || desc || valueStr || EDITABLE_ROLES[axRole] || axRole === "AXButton" || axRole === "AXScrollBar")) {
        var bounds = readBounds(cur);
        pushElementRow({
          role: axRole,
          ...(inWebArea ? { webSurface: true } : {}),
          ...(title ? { title: title } : {}),
          ...(desc ? { description: desc } : {}),
          ...(valueStr ? { value: valueStr } : {}),
          ...(ident ? { identifier: ident } : {}),
          ...(enabledVal !== null ? { enabled: enabledVal } : {}),
          ...(bounds ? { bounds: { x: bounds.x, y: bounds.y, width: bounds.w, height: bounds.h } } : {}),
        });
      }
    }

    if (axRole !== "AXStaticText" && axRole !== "AXImage") {
      var chRes = readAttrWithCode(cur, "AXChildren");
      if (!isObserveNonFatalAxCode(chRes.code)) {
        reasonMap.ax_read_error = true;
      }
      if (chRes.code === 0 && chRes.val && chRes.val.count) {
        var chCount = Number(chRes.val.count);
        for (var ci = Math.min(chCount, maxNodes) - 1; ci >= 0; ci--) {
          stack.push({ el: chRes.val.objectAtIndex(ci), inWebArea: inWebArea });
        }
      }
    }
  }

  if (stack.length > 0 && visited >= maxNodes && !reasonMap.time_limit) {
    reasonMap.node_limit = true;
  }

  var postIdent = resolveJxaPidIdentity(pid);
  var postWid = getAxWindowId(winEl);
  var postBundle =
    postIdent.alive && postIdent.bundleId ? String(postIdent.bundleId).trim() : null;
  var postToken =
    postIdent.alive && postIdent.processToken ? String(postIdent.processToken).trim() : null;
  outTarget = {
    bundleId:
      postBundle || (!expectedBundle && postIdent.alive ? preIdent.bundleId || null : null),
    pid: postIdent.alive && pid > 0 ? pid : null,
    processToken:
      postToken || (!expectedToken && postIdent.alive ? preIdent.processToken || null : null),
    windowId: postWid > 0 ? postWid : null,
  };
  if (
    !postIdent.alive ||
    (expectedToken && !sameProcessTokenLoose(expectedToken, postIdent.processToken, pid)) ||
    (preIdent.processToken && !sameProcessTokenLoose(preIdent.processToken, postIdent.processToken, pid))
  ) {
    reasonMap.process_changed = true;
  }
  if (
    !(postWid > 0) ||
    postWid !== reqWid ||
    (expectedBundle && (!postBundle || postBundle.toLowerCase() !== expectedBundle))
  ) {
    reasonMap.window_mismatch = true;
  }

  var reasons = buildReasons();
  var walkComplete = !reasonMap.node_limit && !reasonMap.time_limit && !reasonMap.ax_read_error && !reasonMap.window_mismatch && !reasonMap.process_changed;
  var elementsComplete = walkComplete && !elementsTruncated && !reasonMap.byte_limit && !reasonMap.unrealized_content;

  return {
    target: outTarget,
    title: winTitle || null,
    source: "native_ax",
    sourceTrusted: true,
    walk_complete: walkComplete,
    elements_complete: elementsComplete,
    observations: observations,
    observations_truncated: observationsTruncated || Boolean(reasonMap.row_limit || reasonMap.byte_limit),
    elements: elements,
    incompleteReasons: reasons,
  };
}

function resolveOwningAxWindow(el, preferredWinEl) {
  if (el) {
    if (readStr(el, "AXRole") === "AXWindow") return el;
    var attrWin = readAttr(el, "AXWindow");
    if (attrWin) return attrWin;
    var cur = el;
    for (var hops = 0; cur && hops < 12; hops++) {
      cur = readAttr(cur, "AXParent");
      if (cur && readStr(cur, "AXRole") === "AXWindow") return cur;
    }
  }
  if (preferredWinEl) return preferredWinEl;
  return null;
}

function verifyElementWindowOwnership(el, preferredWinEl, targetWid) {
  var refWid = el ? getAxWindowId(el) : 0;
  var ownerWin = resolveOwningAxWindow(el, preferredWinEl);
  var ownerWid = ownerWin ? getAxWindowId(ownerWin) : 0;
  var effectiveWid = refWid > 0 ? refWid : ownerWid;
  var mismatch = Boolean(effectiveWid > 0 && Number(targetWid) > 0 && effectiveWid !== Number(targetWid));
  return { ok: !mismatch, effectiveWid: effectiveWid, ownerWin: ownerWin };
}

function resolveVerifiedAxToCgTransform(axWinEl, cgWin) {
  if (!axWinEl || !cgWin || !(cgWin.wid > 0) || !(cgWin.w > 0) || !(cgWin.h > 0)) {
    return { verified: false, axWid: 0, axWinBounds: null, dx: 0, dy: 0, axOriginMismatch: false };
  }
  var axWid = getAxWindowId(axWinEl);
  var axBounds = readBounds(axWinEl);
  if (
    !axBounds ||
    !(axWid > 0) ||
    axWid !== cgWin.wid ||
    Math.abs(axBounds.w - cgWin.w) > 4 ||
    Math.abs(axBounds.h - cgWin.h) > 4
  ) {
    return { verified: false, axWid: axWid, axWinBounds: axBounds, dx: 0, dy: 0, axOriginMismatch: false };
  }
  var dx = cgWin.x - axBounds.x;
  var dy = cgWin.y - axBounds.y;
  var mismatch = Math.abs(dx) > 2 || Math.abs(dy) > 2;
  return { verified: true, axWid: axWid, axWinBounds: axBounds, dx: dx, dy: dy, axOriginMismatch: mismatch };
}

function probeElementAtWindowLocalPoint(appEl, win, baseAxWin, targetLocal, requireExactWid) {
  var xform = resolveVerifiedAxToCgTransform(baseAxWin, win);
  var hitEl = null;
  var hitAxWinEl = null;
  var matchedOrigin = null;
  if (!targetLocal || typeof $.AXUIElementCopyElementAtPosition !== "function") {
    return { hitEl: null, hitAxWinEl: null, xform: xform, matchedOrigin: null };
  }
  try {
    var probeCandidates = [];
    var hasOriginDisambiguation = Boolean(xform.verified && xform.axOriginMismatch);
    if (hasOriginDisambiguation) {
      probeCandidates.push({
        screenX: xform.axWinBounds.x + targetLocal.x,
        screenY: xform.axWinBounds.y + targetLocal.y,
        originX: xform.axWinBounds.x,
        originY: xform.axWinBounds.y,
        requireExactWid: true,
        checkBounds: true
      });
    }
    probeCandidates.push({
      screenX: win.x + targetLocal.x,
      screenY: win.y + targetLocal.y,
      originX: win.x,
      originY: win.y,
      requireExactWid: Boolean(requireExactWid),
      checkBounds: hasOriginDisambiguation
    });

    for (var ci = 0; ci < probeCandidates.length; ci++) {
      var cand = probeCandidates[ci];
      var out = Ref();
      if (Number($.AXUIElementCopyElementAtPosition(appEl, cand.screenX, cand.screenY, out)) === 0 && out[0]) {
        var probed = castOutRefAndRelease(out[0]);
        if (probed) {
          var pOwned = verifyElementWindowOwnership(probed, null, win.wid);
          var widOk = pOwned.ok && (!cand.requireExactWid || !(win.wid > 0) || pOwned.effectiveWid === win.wid);
          if (widOk) {
            var pb = cand.checkBounds ? readBounds(probed) : null;
            var boundsMatch = true;
            if (cand.checkBounds && pb && pb.w > 0 && pb.h > 0) {
              var relLeft = pb.x - cand.originX;
              var relTop = pb.y - cand.originY;
              boundsMatch =
                targetLocal.x >= relLeft - 4 &&
                targetLocal.x <= relLeft + pb.w + 4 &&
                targetLocal.y >= relTop - 4 &&
                targetLocal.y <= relTop + pb.h + 4;
            }
            if (boundsMatch) {
              hitEl = probed;
              matchedOrigin = { x: cand.originX, y: cand.originY };
              if (pOwned.ownerWin) {
                hitAxWinEl = pOwned.ownerWin;
                xform = resolveVerifiedAxToCgTransform(pOwned.ownerWin, win);
              }
              break;
            }
          }
        }
      }
    }
  } catch (e) {}
  return { hitEl: hitEl, hitAxWinEl: hitAxWinEl, xform: xform, matchedOrigin: matchedOrigin };
}

var AX_PRESS_CARD_ROLES = {
  AXButton: true,
  AXPopUpButton: true,
  AXMenuButton: true,
  AXCell: true,
  AXRow: true,
  AXLink: true,
  AXRadioButton: true,
  AXCheckBox: true,
  AXMenuItem: true
};

var AX_PERFORM_ACTION_DEFINITE_NOT_SENT = {
  "-25201": "ax_error",
  "-25202": "element_destroyed_in_background",
  "-25206": "ax_action_unsupported",
  "-25208": "ax_error",
  "-25211": "jxa_accessibility_untrusted"
};

function isReasonablePressTargetBounds(bounds, win, hops) {
  if (!bounds || !(bounds.w > 4) || !(bounds.h > 4)) return false;
  if (win && win.w > 0 && win.h > 0) {
    if (bounds.w > win.w * 0.85 && bounds.h > win.h * 0.85) return false;
    if (hops > 0 && (bounds.w * bounds.h) > (win.w * win.h * 0.50)) return false;
  }
  return true;
}

function retainResolvedTarget(pid, wid, el, ownerWin, role) {
  var id = "rt_" + String(nextResolvedTargetSeq++);
  retainedResolvedOrder.push(id);
  while (retainedResolvedOrder.length > MAX_RETAINED_RESOLVED_TARGETS) {
    var oldId = retainedResolvedOrder.shift();
    delete retainedResolvedTargets[oldId];
  }
  retainedResolvedTargets[id] = {
    pid: pid,
    wid: Number(wid || 0),
    el: el,
    ownerWin: ownerWin || null,
    role: role || null,
    createdAtUptime: Number($.NSProcessInfo.processInfo.systemUptime || 0)
  };
  return id;
}

function findActionTargetInAncestors(hitEl, hitAxWinEl, win, originX, originY) {
  var cardCandidate = null;
  var ownerMismatch = false;
  var oversizedPressRejected = false;
  if (!hitEl) {
    return {
      cardCandidate: null,
      ownerMismatch: false,
      oversizedPressRejected: false
    };
  }
  var cur = hitEl;
  for (var hops = 0; cur && hops <= 6; hops++) {
    var role = readStr(cur, "AXRole");
    if (role === "AXWindow" || role === "AXApplication" || role === "AXScrollArea" || role === "AXWebArea") {
      if (role === "AXWebArea" && getActionNames(cur).indexOf("AXPress") >= 0) {
        oversizedPressRejected = true;
      }
      break;
    }
    var curOwned = verifyElementWindowOwnership(cur, hitAxWinEl || null, win.wid);
    if (!curOwned.ok) {
      ownerMismatch = true;
      break;
    }
    var bounds = readBounds(cur);
    var actions = getActionNames(cur);
    var hasPress = actions.indexOf("AXPress") >= 0;
    var withinWindow = isReasonablePressTargetBounds(bounds, win, hops);
    if (hasPress && !withinWindow) {
      oversizedPressRejected = true;
    }
    var looksCard =
      withinWindow &&
      (hasPress ||
        AX_PRESS_CARD_ROLES[role] ||
        (role === "AXGroup" && bounds.w >= 40 && bounds.h >= 24 && bounds.w <= win.w * 0.65 && bounds.h <= win.h * 0.55));
    if (looksCard) {
      if (cardCandidate && cardCandidate.hasAxPress && !hasPress) {
        break;
      }
      var lx = bounds.x - originX;
      var ly = bounds.y - originY;
      cardCandidate = {
        el: cur,
        ownerWin: curOwned.ownerWin || hitAxWinEl || null,
        role: role,
        hasAxPress: hasPress,
        hops: hops,
        localBounds: { x: lx, y: ly, w: bounds.w, h: bounds.h },
        centerLocalPoint: { x: lx + bounds.w / 2, y: ly + bounds.h / 2 }
      };
      if (hasPress && (hops > 0 || AX_PRESS_CARD_ROLES[role])) break;
    }
    cur = readAttr(cur, "AXParent");
  }
  return {
    cardCandidate: cardCandidate,
    ownerMismatch: ownerMismatch,
    oversizedPressRejected: oversizedPressRejected
  };
}

function handleResolveActionTarget(params) {
  var pid = Number(params.pid || 0);
  if (!pid || pid <= 0) return { resolved: false, reason: "invalid_pid" };

  var win = resolveTargetCgWindow(
    pid,
    params.windowTitle || "",
    params.wid || null,
    params.windowBounds || null,
    null
  );
  if (!win || win.w <= 0 || win.h <= 0) {
    return { resolved: false, reason: "window_not_found" };
  }

  var targetLocal = null;
  if (
    params.localPoint &&
    typeof params.localPoint === "object" &&
    Number.isFinite(Number(params.localPoint.x)) &&
    Number.isFinite(Number(params.localPoint.y))
  ) {
    targetLocal = { x: Number(params.localPoint.x), y: Number(params.localPoint.y) };
  }

  var appEl = createAppElement(pid, 0.5);
  var hitEl = null;
  var hitAxWinEl = null;
  if (params.elementIndex !== null && params.elementIndex !== undefined && String(params.elementIndex) !== "") {
    var byRef = resolveElementHandle(
      pid,
      params.snapshotId,
      String(params.elementIndex),
      params.elementMeta || null,
      params.windowTitle || win.title || "",
      win.wid || params.wid || 0,
      { cgWin: win, maxWalkNodes: 800, walkBudgetSec: 0.45, appTimeoutSec: 0.45 }
    );
    if (byRef && byRef.el) {
      var refOwned = verifyElementWindowOwnership(byRef.el, byRef.winEl, win.wid);
      if (refOwned.ok) {
        hitEl = byRef.el;
        hitAxWinEl = refOwned.ownerWin;
      }
    }
  }

  var baseAxWin = hitAxWinEl || selectTargetWindow(appEl, params.windowTitle || win.title || "", win.wid);
  var xform = resolveVerifiedAxToCgTransform(baseAxWin, win);
  var matchedOrigin = null;

  if (!hitEl && targetLocal) {
    var probedRes = probeElementAtWindowLocalPoint(
      appEl,
      win,
      baseAxWin,
      targetLocal,
      Boolean(Number(params.wid || 0) > 0 && hasAxGetWindowFn)
    );
    if (probedRes.hitEl) {
      hitEl = probedRes.hitEl;
      matchedOrigin = probedRes.matchedOrigin;
      if (probedRes.hitAxWinEl) {
        hitAxWinEl = probedRes.hitAxWinEl;
      }
      xform = probedRes.xform;
    }
  }

  var originX = matchedOrigin ? matchedOrigin.x : (xform.verified ? xform.axWinBounds.x : win.x);
  var originY = matchedOrigin ? matchedOrigin.y : (xform.verified ? xform.axWinBounds.y : win.y);
  if (hitEl && !targetLocal) {
    var rbh = readBounds(hitEl);
    if (rbh && rbh.w > 0 && rbh.h > 0) {
      targetLocal = { x: rbh.x + rbh.w / 2 - originX, y: rbh.y + rbh.h / 2 - originY };
    }
  }

  var ancestorRes = findActionTargetInAncestors(hitEl, hitAxWinEl, win, originX, originY);
  var cardCandidate = ancestorRes.cardCandidate;
  var pressTargetId = null;
  if (cardCandidate && cardCandidate.hasAxPress && cardCandidate.el) {
    pressTargetId = retainResolvedTarget(pid, win.wid, cardCandidate.el, cardCandidate.ownerWin, cardCandidate.role);
  }

  return {
    resolved: Boolean(cardCandidate || targetLocal),
    wid: win.wid,
    windowTitle: win.title || null,
    windowBounds: { x: win.x, y: win.y, w: win.w, h: win.h },
    axOriginMismatch: Boolean(xform.axOriginMismatch),
    role: cardCandidate ? cardCandidate.role : null,
    hasAxPress: cardCandidate ? cardCandidate.hasAxPress : false,
    pressTargetId: pressTargetId,
    hops: cardCandidate ? cardCandidate.hops : 0,
    localBounds: cardCandidate ? cardCandidate.localBounds : null,
    centerLocalPoint: cardCandidate ? cardCandidate.centerLocalPoint : targetLocal,
    reason: cardCandidate ? "ax_card" : targetLocal ? "window_local_point" : "not_found"
  };
}

function handlePressActionTarget(params) {
  var startUptime = Number($.NSProcessInfo.processInfo.systemUptime || 0);
  var prepBudgetSec = Number(params.prepBudgetSec) > 0 ? Number(params.prepBudgetSec) : 0.9;
  var pid = Number(params.pid || 0);
  if (!pid || pid <= 0) {
    return { delivered: false, verified: false, deliveryState: "not_sent", reason: "invalid_pid" };
  }
  if (!isJxaEventPostTrusted()) {
    return {
      delivered: false,
      verified: false,
      deliveryState: "not_sent",
      reason: "jxa_accessibility_untrusted"
    };
  }

  var win = resolveTargetCgWindow(
    pid,
    params.windowTitle || "",
    params.wid || null,
    params.windowBounds || null,
    null
  );
  if (!win || win.w <= 0 || win.h <= 0) {
    return { delivered: false, verified: false, deliveryState: "not_sent", reason: "window_not_found" };
  }

  var pressEl = null;
  var pressRole = "";
  var reqPressTargetId = params.pressTargetId ? String(params.pressTargetId) : "";
  if (reqPressTargetId && retainedResolvedTargets[reqPressTargetId]) {
    var cached = retainedResolvedTargets[reqPressTargetId];
    if (cached.pid !== pid || (win.wid > 0 && cached.wid > 0 && cached.wid !== win.wid)) {
      return {
        delivered: false,
        verified: false,
        deliveryState: "not_sent",
        reason: "element_window_mismatch",
        wid: win.wid
      };
    }
    var ageSec = Number($.NSProcessInfo.processInfo.systemUptime || 0) - Number(cached.createdAtUptime || 0);
    if (ageSec <= RESOLVED_TARGET_TTL_SEC) {
      var cachedRoleRes = readAttrWithCode(cached.el, "AXRole");
      if (cachedRoleRes.code === -25202 || !cachedRoleRes.val) {
        return {
          delivered: false,
          verified: false,
          deliveryState: "not_sent",
          reason: "element_destroyed_in_background",
          wid: win.wid
        };
      }
      var cachedOwned = verifyElementWindowOwnership(cached.el, cached.ownerWin, win.wid);
      if (!cachedOwned.ok) {
        return {
          delivered: false,
          verified: false,
          deliveryState: "not_sent",
          reason: "element_window_mismatch",
          wid: win.wid
        };
      }
      var liveBounds = readBounds(cached.el);
      if (!liveBounds || liveBounds.w <= 0.5 || liveBounds.h <= 0.5) {
        return {
          delivered: false,
          verified: false,
          deliveryState: "not_sent",
          reason: "element_hidden_in_background",
          wid: win.wid
        };
      }
      if (!isReasonablePressTargetBounds(liveBounds, win, 1)) {
        return {
          delivered: false,
          verified: false,
          deliveryState: "not_sent",
          reason: "ax_press_target_oversized",
          wid: win.wid
        };
      }
      if (getActionNames(cached.el).indexOf("AXPress") < 0) {
        return {
          delivered: false,
          verified: false,
          deliveryState: "not_sent",
          reason: "ax_press_not_advertised",
          wid: win.wid
        };
      }
      pressEl = cached.el;
      pressRole = String(ObjC.unwrap(cachedRoleRes.val) || cached.role || "");
    }
  }

  if (!pressEl) {
    var targetLocal = null;
    if (
      params.localPoint &&
      typeof params.localPoint === "object" &&
      Number.isFinite(Number(params.localPoint.x)) &&
      Number.isFinite(Number(params.localPoint.y))
    ) {
      targetLocal = { x: Number(params.localPoint.x), y: Number(params.localPoint.y) };
    }

    var appEl = createAppElement(pid, 0.35);
    var hitEl = null;
    var hitAxWinEl = null;
    var hasElem = params.elementIndex !== null && params.elementIndex !== undefined && String(params.elementIndex) !== "";
    if (hasElem) {
      var byRef = resolveElementHandle(
        pid,
        params.snapshotId,
        String(params.elementIndex),
        params.elementMeta || null,
        params.windowTitle || win.title || "",
        win.wid || params.wid || 0,
        { cgWin: win, maxWalkNodes: 400, walkBudgetSec: 0.30, skipWalk: Boolean(targetLocal), appTimeoutSec: 0.35 }
      );
      if (byRef && byRef.el) {
        var refOwned = verifyElementWindowOwnership(byRef.el, byRef.winEl, win.wid);
        if (!refOwned.ok) {
          return {
            delivered: false,
            verified: false,
            deliveryState: "not_sent",
            reason: "element_window_mismatch",
            wid: win.wid
          };
        }
        hitEl = byRef.el;
        hitAxWinEl = refOwned.ownerWin;
      }
    }

    var matchedOrigin = null;
    var xform = { verified: false, axWinBounds: null, axOriginMismatch: false };
    var metaHasBounds = Boolean(params.elementMeta && params.elementMeta.bounds);
    if (!hitEl && targetLocal && !(hasElem && String(params.elementIndex) !== "0" && metaHasBounds)) {
      var baseAxWin = selectTargetWindow(appEl, params.windowTitle || win.title || "", win.wid);
      var probedRes = probeElementAtWindowLocalPoint(
        appEl,
        win,
        baseAxWin,
        targetLocal,
        Boolean(Number(params.wid || 0) > 0 && hasAxGetWindowFn)
      );
      if (probedRes.hitEl) {
        hitEl = probedRes.hitEl;
        hitAxWinEl = probedRes.hitAxWinEl;
        matchedOrigin = probedRes.matchedOrigin;
        xform = probedRes.xform;
      }
    } else if (hitEl && hitAxWinEl) {
      xform = resolveVerifiedAxToCgTransform(hitAxWinEl, win);
    }

    if (!hitEl) {
      return {
        delivered: false,
        verified: false,
        deliveryState: "not_sent",
        reason: "element_not_found",
        wid: win.wid
      };
    }

    var originX = matchedOrigin ? matchedOrigin.x : (xform.verified ? xform.axWinBounds.x : win.x);
    var originY = matchedOrigin ? matchedOrigin.y : (xform.verified ? xform.axWinBounds.y : win.y);
    var ancestorRes = findActionTargetInAncestors(hitEl, hitAxWinEl, win, originX, originY);
    if (ancestorRes.ownerMismatch) {
      return {
        delivered: false,
        verified: false,
        deliveryState: "not_sent",
        reason: "element_window_mismatch",
        wid: win.wid
      };
    }
    if (ancestorRes.cardCandidate && ancestorRes.cardCandidate.hasAxPress && ancestorRes.cardCandidate.el) {
      pressEl = ancestorRes.cardCandidate.el;
      pressRole = ancestorRes.cardCandidate.role || "";
    } else if (ancestorRes.oversizedPressRejected) {
      return {
        delivered: false,
        verified: false,
        deliveryState: "not_sent",
        reason: "ax_press_target_oversized",
        wid: win.wid
      };
    } else {
      return {
        delivered: false,
        verified: false,
        deliveryState: "not_sent",
        reason: "ax_press_not_advertised",
        wid: win.wid
      };
    }
  }

  if ((Number($.NSProcessInfo.processInfo.systemUptime || 0) - startUptime) >= prepBudgetSec) {
    return {
      delivered: false,
      verified: false,
      deliveryState: "not_sent",
      reason: "prep_budget_exceeded",
      wid: win.wid
    };
  }
  var reqPressWid = Number(params.requiredWindowId || 0);
  if (reqPressWid > 0) {
    if (win.wid !== reqPressWid) {
      return { delivered: false, verified: false, deliveryState: "not_sent", reason: "WINDOW_ROUTE_UNPROVEN", wid: win.wid };
    }
    var reqPressOwn = requireExactElementWindowOwnership(pressEl, null, reqPressWid);
    if (!reqPressOwn.ok) {
      return { delivered: false, verified: false, deliveryState: "not_sent", reason: "WINDOW_ROUTE_UNPROVEN", wid: win.wid };
    }
  }
  var pressGuard = evaluateJxaSecurityPromptGuard({
    routeKind: "ax",
    pid: pid,
    windowId: win.wid
  });
  if (!pressGuard.ok) {
    return pressGuard;
  }

  try {
    if (typeof $.AXUIElementSetMessagingTimeout === "function") {
      $.AXUIElementSetMessagingTimeout(pressEl, 0.8);
    }
  } catch (e) {}

  var err = Number($.AXUIElementPerformAction(pressEl, $("AXPress")));
  if (err === 0) {
    return {
      delivered: true,
      verified: false,
      deliveryState: "delivered",
      method: "ax_press",
      wid: win.wid,
      role: pressRole || null,
      reason: "ok",
      code: 0
    };
  }
  var notSentReason = AX_PERFORM_ACTION_DEFINITE_NOT_SENT[String(err)] || null;
  if (notSentReason) {
    return {
      delivered: false,
      verified: false,
      deliveryState: "not_sent",
      method: "ax_press",
      wid: win.wid,
      role: pressRole || null,
      reason: notSentReason,
      code: err
    };
  }
  return {
    delivered: false,
    verified: false,
    deliveryState: "sent_unknown",
    method: "ax_press",
    wid: win.wid,
    role: pressRole || null,
    reason: err === -25204 ? "ax_cannot_complete" : "ax_outcome_unknown",
    code: err
  };
}

function handleWindowClick(params) {
  var startUptime = Number($.NSProcessInfo.processInfo.systemUptime || 0);
  var prepBudgetSec = Number(params.prepBudgetSec) > 0 ? Number(params.prepBudgetSec) : 1.1;
  var pid = Number(params.pid || 0);
  if (!pid || pid <= 0) return { delivered: false, deliveryState: "not_sent", reason: "invalid_pid" };

  var hasLocalPoint = Boolean(
    params.localPoint &&
      typeof params.localPoint === "object" &&
      Number.isFinite(Number(params.localPoint.x)) &&
      Number.isFinite(Number(params.localPoint.y))
  );
  var hasElem = params.elementIndex !== null && params.elementIndex !== undefined && String(params.elementIndex) !== "";
  var elemIdxStr = hasElem ? String(params.elementIndex) : "";
  var hasXY =
    params.x !== null &&
    params.x !== undefined &&
    params.y !== null &&
    params.y !== undefined &&
    Number.isFinite(Number(params.x)) &&
    Number.isFinite(Number(params.y));

  if (!hasLocalPoint && !hasElem && !hasXY) {
    return { delivered: false, deliveryState: "not_sent", reason: "missing_target" };
  }
  if (!hasLocalPoint && !hasElem && params.screenCoords !== true && Number(params.frameWidth) > 0 && Number(params.frameHeight) > 0) {
    var preRx = Number(params.x);
    var preRy = Number(params.y);
    var preFw = Number(params.frameWidth);
    var preFh = Number(params.frameHeight);
    if (preRx < 0 || preRy < 0 || preRx > preFw + 1 || preRy > preFh + 1) {
      return { delivered: false, deliveryState: "not_sent", reason: "out_of_bounds" };
    }
  }

  var targetWinAxBounds = null;
  var owningAxWin = null;
  var elemAxWid = 0;
  var elCenter = null;

  if (!hasLocalPoint && hasElem && elemIdxStr !== "0") {
    var resolved = resolveElementHandle(
      pid,
      params.snapshotId,
      elemIdxStr,
      params.elementMeta || null,
      params.windowTitle || "",
      params.wid || 0,
      {
        maxWalkNodes: 400,
        walkBudgetSec: 0.35,
        expectedWindowSize: params.expectedWindowSize || null,
        appTimeoutSec: 0.45
      }
    );
    if (!resolved.el) {
      return { delivered: false, deliveryState: "not_sent", reason: "element_not_found" };
    }
    var eb = readBounds(resolved.el);
    if (!eb || eb.w <= 0 || eb.h <= 0) {
      return { delivered: false, deliveryState: "not_sent", reason: "element_bounds_unavailable" };
    }
    elCenter = { x: eb.x + eb.w / 2, y: eb.y + eb.h / 2 };
    var elOwned = verifyElementWindowOwnership(resolved.el, resolved.winEl || null, params.wid || null);
    owningAxWin = elOwned.ownerWin;
    elemAxWid = elOwned.effectiveWid || Number((params.elementMeta && params.elementMeta.windowId) || 0);
    if (owningAxWin) {
      var wb = readBounds(owningAxWin);
      if (wb && wb.w >= 120 && wb.h >= 80) {
        targetWinAxBounds = wb;
      }
    }
  } else if (hasElem && elemIdxStr !== "0") {
    var rSnap = params.snapshotId ? retainedSnapshots[String(params.snapshotId)] : null;
    var rEntry = rSnap && rSnap.elements ? rSnap.elements[elemIdxStr] : null;
    var rEl = rEntry && rEntry.el ? rEntry.el : null;
    var rOwned = (rEl || (rSnap && rSnap.windowEl))
      ? verifyElementWindowOwnership(rEl, rSnap ? rSnap.windowEl : null, params.wid || null)
      : null;
    elemAxWid =
      (rOwned && rOwned.effectiveWid ? rOwned.effectiveWid : 0) ||
      Number((params.elementMeta && params.elementMeta.windowId) || 0);
  }

  var win = resolveTargetCgWindow(
    pid,
    params.windowTitle || "",
    params.wid || null,
    params.windowBounds || null,
    targetWinAxBounds
  );
  if (!win || win.w <= 0 || win.h <= 0) {
    return { delivered: false, deliveryState: "not_sent", reason: "window_not_found" };
  }
  if (elemAxWid > 0 && win.wid > 0 && elemAxWid !== win.wid) {
    return {
      delivered: false,
      deliveryState: "not_sent",
      method: null,
      reason: "element_window_mismatch",
      wid: win.wid
    };
  }
  var axToCg = resolveVerifiedAxToCgTransform(owningAxWin, win);

  if (hasLocalPoint && hasElem && elemIdxStr !== "0" && params.snapshotId && retainedSnapshots[String(params.snapshotId)]) {
    var liveRefRes = handleVerifyLiveRef({
      snapshotId: params.snapshotId,
      elementIndex: elemIdxStr,
      expectedPid: pid,
      requireBound: false
    });
    if (liveRefRes && liveRefRes.ok === false) {
      return { delivered: false, deliveryState: "not_sent", reason: liveRefRes.reason || "element_stale_in_background" };
    }
  }

  var localX = 0;
  var localY = 0;
  var screenX = 0;
  var screenY = 0;

  if ((hasLocalPoint || hasXY) && params.screenCoords !== true && params.expectedWindowSize && typeof params.expectedWindowSize === "object") {
    var expW = Number(params.expectedWindowSize.width || params.expectedWindowSize.w || 0);
    var expH = Number(params.expectedWindowSize.height || params.expectedWindowSize.h || 0);
    if (
      (expW > 0 && Math.abs(win.w - expW) > 4) ||
      (expH > 0 && Math.abs(win.h - expH) > 4)
    ) {
      return { delivered: false, deliveryState: "not_sent", reason: "window_resized" };
    }
  }

  if (hasLocalPoint) {
    var lpx = Number(params.localPoint.x);
    var lpy = Number(params.localPoint.y);
    if (lpx < 0 || lpy < 0 || lpx > win.w + 1 || lpy > win.h + 1) {
      return { delivered: false, deliveryState: "not_sent", reason: "out_of_bounds" };
    }
    localX = lpx;
    localY = lpy;
    screenX = win.x + localX;
    screenY = win.y + localY;
  } else if (elCenter) {
    if (axToCg.verified && axToCg.axOriginMismatch) {
      localX = elCenter.x - axToCg.axWinBounds.x;
      localY = elCenter.y - axToCg.axWinBounds.y;
      screenX = win.x + localX;
      screenY = win.y + localY;
    } else {
      screenX = elCenter.x;
      screenY = elCenter.y;
      localX = screenX - win.x;
      localY = screenY - win.y;
    }
  } else if (hasElem && elemIdxStr === "0") {
    localX = win.w / 2;
    localY = win.h / 2;
    screenX = win.x + localX;
    screenY = win.y + localY;
  } else if (hasXY) {
    var rx = Number(params.x);
    var ry = Number(params.y);
    if (params.screenCoords === true) {
      screenX = rx;
      screenY = ry;
      localX = screenX - win.x;
      localY = screenY - win.y;
    } else {
      var fw = Number(params.frameWidth) > 0 ? Number(params.frameWidth) : win.w;
      var fh = Number(params.frameHeight) > 0 ? Number(params.frameHeight) : win.h;
      if (rx < 0 || ry < 0 || rx > fw + 1 || ry > fh + 1) {
        return { delivered: false, deliveryState: "not_sent", reason: "out_of_bounds" };
      }
      localX = (rx / fw) * win.w;
      localY = (ry / fh) * win.h;
      screenX = win.x + localX;
      screenY = win.y + localY;
    }
  } else {
    return { delivered: false, deliveryState: "not_sent", reason: "missing_target" };
  }

  var reqClickWid = Number(params.requiredWindowId || 0);
  var useSkyLight = Boolean(hasSkyLightWindowPost && win.wid > 0);
  if (reqClickWid > 0 && win.wid !== reqClickWid) {
    return {
      delivered: false,
      deliveryState: "not_sent",
      method: null,
      reason: "WINDOW_ROUTE_UNPROVEN",
      wid: win.wid
    };
  }
  if (!useSkyLight && (reqClickWid > 0 || params.allowAppPostFallback !== true)) {
    return {
      delivered: false,
      deliveryState: "not_sent",
      method: null,
      reason: reqClickWid > 0
        ? "WINDOW_ROUTE_UNPROVEN"
        : (!hasSkyLightWindowPost ? "skylight_unavailable" : "window_id_unavailable")
    };
  }
  if (!isJxaEventPostTrusted()) {
    return {
      delivered: false,
      deliveryState: "not_sent",
      method: null,
      reason: "jxa_accessibility_untrusted",
      wid: win.wid
    };
  }
  if ((Number($.NSProcessInfo.processInfo.systemUptime || 0) - startUptime) >= prepBudgetSec) {
    return {
      delivered: false,
      deliveryState: "not_sent",
      method: null,
      reason: "prep_budget_exceeded",
      wid: win.wid
    };
  }
  var wClickGuard = evaluateJxaSecurityPromptGuard({
    routeKind: "window_click",
    pid: pid,
    windowId: win.wid,
    pointPt: { x: screenX, y: screenY }
  });
  if (!wClickGuard.ok) {
    return wClickGuard;
  }
  var clickProcessToken = getJxaProcessToken(pid);
  if (!clickProcessToken) return { delivered: false, deliveryState: "not_sent", reason: "PROCESS_IDENTITY_UNPROVEN" };
  if (params.expectedProcessToken && !sameProcessTokenLoose(params.expectedProcessToken, clickProcessToken, pid)) {
    return { delivered: false, deliveryState: "not_sent", reason: "PROCESS_TOKEN_MISMATCH" };
  }

  var btn = String(params.button || "left").toLowerCase();
  var downType = btn === "right" ? 3 : btn === "middle" ? 25 : 1;
  var upType = btn === "right" ? 4 : btn === "middle" ? 26 : 2;
  var cgBtn = btn === "right" ? 1 : btn === "middle" ? 2 : 0;
  var clickCount = Math.max(1, Math.min(3, Math.round(Number(params.clickCount) || 1)));

  var anyPosted = false;
  var completedPairs = 0;
  function postStep(evType, clickState, pressure) {
    var src = null;
    var ev = null;
    try {
      src = $.CGEventSourceCreate(0);
      ev = $.CGEventCreateMouseEvent(src, evType, { x: screenX, y: screenY }, cgBtn);
      if (!src || !ev) return false;
      var ns = Math.floor($.NSProcessInfo.processInfo.systemUptime * 1e9);
      $.CGEventSetTimestamp(ev, ns);
      $.CGEventSetIntegerValueField(ev, $.kCGMouseEventClickState, clickState);
      $.CGEventSetIntegerValueField(ev, $.kCGMouseEventButtonNumber, cgBtn);
      if (pressure > 0) {
        $.CGEventSetDoubleValueField(ev, 38, pressure);
      }
      anyPosted = true;
      postSkyLightOrPidEvent(ev, pid, win.wid, localX, localY, useSkyLight, clickState, cgBtn, params.syntheticTag);
      return true;
    } finally {
      if (ev) { try { $.CFRelease(ev); } catch (e1) {} }
      if (src) { try { $.CFRelease(src); } catch (e2) {} }
    }
  }

  var mouseDownPending = false;
  function clickStepAllowed() {
    var currentWin = resolveTargetCgWindow(pid, params.windowTitle || "", win.wid, null, null);
    if (!currentWin || currentWin.wid !== win.wid) return false;
    if (!sameProcessTokenLoose(clickProcessToken, getJxaProcessToken(pid), pid)) return false;
    return evaluateJxaSecurityPromptGuard({ routeKind: "window_click", pid: pid, windowId: win.wid, pointPt: { x: screenX, y: screenY } }).ok;
  }
  try {
    postStep(5, 0, 0.0);
    $.NSThread.sleepForTimeInterval(0.012);
    for (var c = 1; c <= clickCount; c++) {
      if (!clickStepAllowed()) return { delivered: false, deliveryState: "sent_unknown", fatal: true, reason: "click_target_unproven", wid: win.wid };
      var dOk = postStep(downType, c, 1.0);
      if (dOk) mouseDownPending = true;
      $.NSThread.sleepForTimeInterval(0.022);
      if (!clickStepAllowed()) return { delivered: false, deliveryState: "sent_unknown", fatal: true, reason: "click_target_unproven", wid: win.wid };
      var uOk = postStep(upType, c, 0.0);
      if (uOk) mouseDownPending = false;
      if (dOk && uOk) completedPairs += 1;
      if (c < clickCount) {
        $.NSThread.sleepForTimeInterval(0.028);
      }
    }
  } catch (postErr) {
    try {
      if (mouseDownPending && clickStepAllowed()) postStep(upType, 1, 0.0);
    } catch (eu) {}
    if (anyPosted) {
      return {
        delivered: false,
        deliveryState: "sent_unknown",
        method: useSkyLight ? "window_post" : "app_post",
        reason: "click_post_exception",
        wid: win.wid
      };
    }
    return {
      delivered: false,
      deliveryState: "not_sent",
      method: null,
      reason: "click_post_exception",
      wid: win.wid
    };
  }

  if (!anyPosted) {
    return {
      delivered: false,
      deliveryState: "not_sent",
      method: null,
      reason: "event_post_failed",
      wid: win.wid
    };
  }
  if (completedPairs !== clickCount) {
    return {
      delivered: false,
      deliveryState: "sent_unknown",
      method: useSkyLight ? "window_post" : "app_post",
      reason: "partial_click_post",
      wid: win.wid
    };
  }

  return {
    delivered: true,
    method: useSkyLight ? "window_post" : "app_post",
    wid: win.wid,
    localX: Number(localX.toFixed(2)),
    localY: Number(localY.toFixed(2))
  };
}

var KEYCODE_MAP = (function () {
  var m = {
    a: 0, s: 1, d: 2, f: 3, h: 4, g: 5, z: 6, x: 7, c: 8, v: 9, b: 11,
    q: 12, w: 13, e: 14, r: 15, y: 16, t: 17, "1": 18, "2": 19, "3": 20,
    "4": 21, "6": 22, "5": 23, equal: 24, "=": 24, "9": 25, "7": 26,
    minus: 27, "-": 27, "8": 28, "0": 29, bracketright: 30, "]": 30,
    o: 31, u: 32, bracketleft: 33, "[": 33, i: 34, p: 35, l: 37, j: 38,
    apostrophe: 39, "'": 39, k: 40, semicolon: 41, ";": 41,
    comma: 43, ",": 43, slash: 44, "/": 44, n: 45, m: 46, period: 47, ".": 47,
    grave: 50,
    "return": 36, enter: 36, kp_enter: 76, tab: 48, space: 49, " ": 49,
    backspace: 51, "delete": 117, forwarddelete: 117, escape: 53, esc: 53,
    up: 126, arrowup: 126, down: 125, arrowdown: 125,
    left: 123, arrowleft: 123, right: 124, arrowright: 124,
    home: 115, end: 119, page_up: 116, pageup: 116, prior: 116,
    page_down: 121, pagedown: 121, next: 121,
    f1: 122, f2: 120, f3: 99, f4: 118, f5: 96, f6: 97, f7: 98, f8: 100,
    f9: 101, f10: 109, f11: 103, f12: 111, f13: 105, f14: 107, f15: 113,
    f16: 106, f17: 64, f18: 79, f19: 80, f20: 90,
    kp_0: 82, kp_1: 83, kp_2: 84, kp_3: 85, kp_4: 86, kp_5: 87, kp_6: 88,
    kp_7: 89, kp_8: 91, kp_9: 92, kp_decimal: 65, kp_multiply: 67,
    kp_plus: 69, kp_add: 69, kp_clear: 71, kp_divide: 75,
    kp_subtract: 78, kp_minus: 78, kp_equal: 81
  };
  m[String.fromCharCode(92)] = 42;
  m.backslash = 42;
  m[String.fromCharCode(96)] = 50;
  return m;
})();

var SHIFTED_ASCII_MAP = {
  "!": "1", "@": "2", "#": "3", "$": "4", "%": "5", "^": "6", "&": "7", "*": "8",
  "(": "9", ")": "0", "_": "-", "+": "=", "{": "[", "}": "]", "|": "backslash",
  ":": ";", "\"": "'", "<": ",", ">": ".", "?": "/", "~": "grave",
  exclam: "1", at: "2", numbersign: "3", dollar: "4", percent: "5",
  asciicircum: "6", ampersand: "7", asterisk: "8", parenleft: "9", parenright: "0",
  underscore: "-", plus: "=", braceleft: "[", braceright: "]", bar: "backslash",
  colon: ";", quotedbl: "'", less: ",", greater: ".", question: "/", asciitilde: "grave"
};

var MODIFIER_FLAG_MAP = {
  "super": 0x100000, super_l: 0x100000, super_r: 0x100000,
  cmd: 0x100000, command: 0x100000, meta: 0x100000, win: 0x100000,
  shift: 0x020000, shift_l: 0x020000, shift_r: 0x020000,
  ctrl: 0x040000, control: 0x040000, control_l: 0x040000, control_r: 0x040000,
  alt: 0x080000, option: 0x080000, opt: 0x080000, alt_l: 0x080000, alt_r: 0x080000
};

var STANDALONE_MOD_KEYCODE = {
  "super": 55, super_l: 55, super_r: 54, cmd: 55, command: 55, meta: 55,
  shift: 56, shift_l: 56, shift_r: 60,
  ctrl: 59, control: 59, control_l: 59, control_r: 62,
  alt: 58, option: 58, opt: 58, alt_l: 58, alt_r: 61
};

function parseKeyChord(chordStr) {
  var raw = String(chordStr || "").trim();
  if (!raw) return null;
  if (raw === "+") return { keyCode: 24, flags: 0x020000 };
  if (raw.length > 1 && raw.slice(-2) === "++") {
    var modPrefix = raw.slice(0, -2);
    if (!modPrefix || modPrefix.slice(-1) === "+") return null;
    var modParts = modPrefix.split("+");
    var plusFlags = 0;
    for (var m = 0; m < modParts.length; m++) {
      var mp = modParts[m].trim().toLowerCase();
      if (!mp || !MODIFIER_FLAG_MAP[mp]) return null;
      plusFlags = plusFlags | MODIFIER_FLAG_MAP[mp];
    }
    return { keyCode: 24, flags: plusFlags | 0x020000 };
  }
  var parts = raw.split("+");
  var flags = 0;
  for (var i = 0; i < parts.length - 1; i++) {
    var modToken = parts[i].trim().toLowerCase();
    if (!modToken || !MODIFIER_FLAG_MAP[modToken]) return null;
    flags = flags | MODIFIER_FLAG_MAP[modToken];
  }
  var keyToken = parts[parts.length - 1].trim();
  if (!keyToken) return null;
  var keyLower = keyToken.toLowerCase();
  if (parts.length === 1 && STANDALONE_MOD_KEYCODE[keyLower] !== undefined) {
    return { keyCode: STANDALONE_MOD_KEYCODE[keyLower], flags: MODIFIER_FLAG_MAP[keyLower] || 0 };
  }
  if (keyToken.length === 1 && keyToken >= "A" && keyToken <= "Z" && flags === 0) {
    flags = flags | 0x020000;
  }
  if (SHIFTED_ASCII_MAP[keyToken]) {
    flags = flags | 0x020000;
    keyLower = SHIFTED_ASCII_MAP[keyToken];
  } else if (SHIFTED_ASCII_MAP[keyLower]) {
    flags = flags | 0x020000;
    keyLower = SHIFTED_ASCII_MAP[keyLower];
  }
  var code = KEYCODE_MAP[keyLower];
  if (code === undefined) return null;
  return { keyCode: code, flags: flags };
}

function postRawKeyCode(pid, wid, keyCode, flags, syntheticTag, mayRelease) {
  var src = null;
  var down = null;
  var up = null;
  var anyPosted = false;
  try {
    src = $.CGEventSourceCreate(0);
    down = $.CGEventCreateKeyboardEvent(src, keyCode, true);
    up = $.CGEventCreateKeyboardEvent(src, keyCode, false);
    if (!src || !down || !up) return { ok: false, anyPosted: false, reason: "event_create_failed" };
    stampSyntheticUserData(down, syntheticTag);
    stampSyntheticUserData(up, syntheticTag);
    var nsDown = Math.floor($.NSProcessInfo.processInfo.systemUptime * 1e9);
    $.CGEventSetTimestamp(down, nsDown);
    $.CGEventSetFlags(down, flags || 0);
    if (hasSkyLightWindowPost) {
      $.SLEventSetIntegerValueField(down, 40, pid);
      if (wid > 0) $.SLEventSetIntegerValueField(down, 51, wid);
    }
    anyPosted = true;
    $.CGEventPostToPid(pid, down);
    $.NSThread.sleepForTimeInterval(0.010);
    if (mayRelease && !mayRelease()) return { ok: false, anyPosted: true, reason: "release_unproven" };
    var nsUp = Math.floor($.NSProcessInfo.processInfo.systemUptime * 1e9);
    $.CGEventSetTimestamp(up, nsUp);
    $.CGEventSetFlags(up, flags || 0);
    if (hasSkyLightWindowPost) {
      $.SLEventSetIntegerValueField(up, 40, pid);
      if (wid > 0) $.SLEventSetIntegerValueField(up, 51, wid);
    }
    $.CGEventPostToPid(pid, up);
    return { ok: true, anyPosted: true, reason: "ok" };
  } catch (e) {
    return { ok: false, anyPosted: anyPosted, reason: "key_post_exception" };
  } finally {
    if (down) { try { $.CFRelease(down); } catch (e1) {} }
    if (up) { try { $.CFRelease(up); } catch (e2) {} }
    if (src) { try { $.CFRelease(src); } catch (e3) {} }
  }
}

function handleWindowKey(params) {
  var pid = Number(params.pid || 0);
  if (!pid || pid <= 0) return { delivered: false, deliveryState: "not_sent", reason: "invalid_pid" };
  var rawKey = String(params.key || "");
  if (!rawKey.trim()) return { delivered: false, deliveryState: "not_sent", reason: "empty_key" };

  var tokens = rawKey === " " ? ["space"] : rawKey.trim().split(/\s+/);
  var parsedChords = [];
  for (var i = 0; i < tokens.length; i++) {
    var parsed = parseKeyChord(tokens[i]);
    if (!parsed) {
      return { delivered: false, deliveryState: "not_sent", reason: "unsupported_key", key: tokens[i] };
    }
    parsedChords.push(parsed);
  }

  var reqWid = Number(params.wid || 0);
  var win = resolveTargetCgWindow(pid, params.windowTitle || "", reqWid > 0 ? reqWid : null, null, null);
  if (reqWid > 0 && (!win || !(win.wid > 0))) {
    return { delivered: false, deliveryState: "not_sent", reason: "window_not_found" };
  }
  var wid = win && win.wid > 0 ? win.wid : 0;
  if (!isJxaEventPostTrusted()) {
    return { delivered: false, deliveryState: "not_sent", reason: "jxa_accessibility_untrusted", wid: wid };
  }
  var appEl = $.AXUIElementCreateApplication(pid);
  var requiredWid = Number(params.requiredWindowId || 0);
  var keyVerify = verifyWindowKeyDispatch(appEl, pid, requiredWid, params.expectedProcessToken || null);
  if (!keyVerify.ok) {
    return {
      delivered: false,
      deliveryState: "not_sent",
      reason: keyVerify.reason || "WINDOW_ROUTE_UNPROVEN",
      wid: wid,
      requiredWindowId: requiredWid > 0 ? requiredWid : null
    };
  }
  var deliveryScope = keyVerify.deliveryScope || "pid_target";
  var guardTarget = {
    routeKind: "window_key",
    pid: pid,
    windowId: requiredWid > 0 ? requiredWid : (wid > 0 ? wid : 0),
    requiresForegroundFocus: params.requiresForegroundFocus !== false
  };
  var initialGuard = evaluateJxaSecurityPromptGuard(guardTarget);
  if (!initialGuard.ok) {
    return initialGuard;
  }

  var anyPosted = false;
  try {
    for (var j = 0; j < parsedChords.length; j++) {
      if (j > 0 && anyPosted) {
        var stepVerify = verifyWindowKeyDispatch(appEl, pid, requiredWid, params.expectedProcessToken || null);
        if (!stepVerify.ok) {
          return {
            delivered: false,
            partial: true,
            deliveryState: "sent_unknown",
            reason: stepVerify.reason || "WINDOW_ROUTE_UNPROVEN",
            wid: wid
          };
        }
        var stepGuard = evaluateJxaSecurityPromptGuard(guardTarget);
        if (!stepGuard.ok) {
          return {
            delivered: false,
            partial: true,
            deliveryState: "sent_unknown",
            fatal: true,
            code: stepGuard.code,
            reason: stepGuard.reason,
            securityPrompt: stepGuard.securityPrompt,
            wid: wid
          };
        }
      }
      var kr = postRawKeyCode(pid, wid, parsedChords[j].keyCode, parsedChords[j].flags, params.syntheticTag, function () {
        return verifyWindowKeyDispatch(appEl, pid, requiredWid, params.expectedProcessToken || null).ok &&
          evaluateJxaSecurityPromptGuard(guardTarget).ok;
      });
      if (kr.anyPosted) anyPosted = true;
      if (!kr.ok) {
        return {
          delivered: false,
          deliveryState: anyPosted ? "sent_unknown" : "not_sent",
          reason: anyPosted ? "partial_key_post" : (kr.reason || "event_create_failed"),
          wid: wid
        };
      }
      if (j < parsedChords.length - 1) {
        $.NSThread.sleepForTimeInterval(0.012);
      }
    }
  } catch (keyErr) {
    return {
      delivered: false,
      deliveryState: anyPosted ? "sent_unknown" : "not_sent",
      reason: anyPosted ? "partial_key_post" : "key_post_exception",
      wid: wid
    };
  }
  return { delivered: true, wid: wid, deliveryScope: deliveryScope };
}

function postUnicodeChunk(pid, wid, chunkStr, syntheticTag, mayRelease) {
  var src = null;
  var down = null;
  var up = null;
  var anyPosted = false;
  try {
    src = $.CGEventSourceCreate(0);
    down = $.CGEventCreateKeyboardEvent(src, 0, true);
    up = $.CGEventCreateKeyboardEvent(src, 0, false);
    if (!src || !down || !up) return { ok: false, anyPosted: false, reason: "event_create_failed" };
    stampSyntheticUserData(down, syntheticTag);
    stampSyntheticUserData(up, syntheticTag);
    var nsStr = $(chunkStr);
    var uLen = Number(nsStr.length);
    var utf16Data = nsStr.dataUsingEncoding($.NSUTF16LittleEndianStringEncoding);
    if (!utf16Data || utf16Data.isNil()) return { ok: false, anyPosted: false, reason: "unicode_encode_failed" };
    $.CGEventSetTimestamp(down, Math.floor($.NSProcessInfo.processInfo.systemUptime * 1e9));
    $.CGEventSetFlags(down, 0);
    $.CGEventKeyboardSetUnicodeString(down, uLen, utf16Data.bytes);
    if (hasSkyLightWindowPost) {
      $.SLEventSetIntegerValueField(down, 40, pid);
      if (wid > 0) $.SLEventSetIntegerValueField(down, 51, wid);
    }
    anyPosted = true;
    $.CGEventPostToPid(pid, down);
    $.NSThread.sleepForTimeInterval(0.008);
    if (mayRelease && !mayRelease()) return { ok: false, anyPosted: true, reason: "release_unproven" };
    $.CGEventSetTimestamp(up, Math.floor($.NSProcessInfo.processInfo.systemUptime * 1e9));
    $.CGEventSetFlags(up, 0);
    $.CGEventKeyboardSetUnicodeString(up, uLen, utf16Data.bytes);
    if (hasSkyLightWindowPost) {
      $.SLEventSetIntegerValueField(up, 40, pid);
      if (wid > 0) $.SLEventSetIntegerValueField(up, 51, wid);
    }
    $.CGEventPostToPid(pid, up);
    return { ok: true, anyPosted: true, reason: "ok" };
  } catch (e) {
    return { ok: false, anyPosted: anyPosted, reason: "text_post_exception" };
  } finally {
    if (down) { try { $.CFRelease(down); } catch (e1) {} }
    if (up) { try { $.CFRelease(up); } catch (e2) {} }
    if (src) { try { $.CFRelease(src); } catch (e3) {} }
  }
}

function handleWindowText(params) {
  var pid = Number(params.pid || 0);
  if (!pid || pid <= 0) return { delivered: false, deliveryState: "not_sent", reason: "invalid_pid" };
  if (!hasUnicodeKeyboardFn) return { delivered: false, deliveryState: "not_sent", reason: "unicode_fn_unavailable" };
  if (!isJxaEventPostTrusted()) {
    return { delivered: false, deliveryState: "not_sent", reason: "jxa_accessibility_untrusted", wid: 0 };
  }
  var text = String(params.text === undefined || params.text === null ? "" : params.text);
  if (!text.length) return { delivered: true, wid: 0 };

  var reqWid = Number(params.wid || 0);
  var win = resolveTargetCgWindow(pid, params.windowTitle || "", reqWid > 0 ? reqWid : null, null, null);
  if (reqWid > 0 && (!win || !(win.wid > 0))) {
    return { delivered: false, deliveryState: "not_sent", reason: "window_not_found" };
  }
  var wid = win && win.wid > 0 ? win.wid : 0;
  var appEl = $.AXUIElementCreateApplication(pid);
  var requiredWid = Number(params.requiredWindowId || 0);
  var keyVerify = verifyWindowKeyDispatch(appEl, pid, requiredWid, params.expectedProcessToken || null);
  if (!keyVerify.ok) {
    return {
      delivered: false,
      deliveryState: "not_sent",
      reason: keyVerify.reason || "WINDOW_ROUTE_UNPROVEN",
      wid: wid,
      requiredWindowId: requiredWid > 0 ? requiredWid : null
    };
  }
  var deliveryScope = keyVerify.deliveryScope || "pid_target";
  var guardTarget = {
    routeKind: "window_text",
    pid: pid,
    windowId: requiredWid > 0 ? requiredWid : (wid > 0 ? wid : 0),
    requiresForegroundFocus: params.requiresForegroundFocus !== false
  };
  var initialGuard = evaluateJxaSecurityPromptGuard(guardTarget);
  if (!initialGuard.ok) {
    return initialGuard;
  }

  var CR = String.fromCharCode(13);
  var LF = String.fromCharCode(10);
  var TAB = String.fromCharCode(9);
  var i = 0;
  var cur = "";
  var anyPosted = false;

  function textFail(stepRes) {
    if (stepRes && stepRes.anyPosted) anyPosted = true;
    return {
      delivered: false,
      partial: anyPosted,
      deliveryState: anyPosted ? "sent_unknown" : "not_sent",
      fatal: Boolean(stepRes && stepRes.fatal),
      code: stepRes && stepRes.code ? stepRes.code : undefined,
      securityPrompt: stepRes && stepRes.securityPrompt ? stepRes.securityPrompt : undefined,
      reason: anyPosted
        ? ((stepRes && stepRes.fatal) ? stepRes.reason : "partial_text_post")
        : (stepRes && stepRes.reason ? stepRes.reason : "event_create_failed"),
      wid: wid
    };
  }

  function checkPerStepSafety() {
    var stepVerify = verifyWindowKeyDispatch(appEl, pid, requiredWid, params.expectedProcessToken || null);
    if (!stepVerify.ok) {
      return { reason: stepVerify.reason || "WINDOW_ROUTE_UNPROVEN" };
    }
    var stepGuard = evaluateJxaSecurityPromptGuard(guardTarget);
    if (!stepGuard.ok) {
      return stepGuard;
    }
    return null;
  }

  function flushRun() {
    if (!cur.length) return null;
    var preErr = checkPerStepSafety();
    if (preErr) return textFail(preErr);
    var r = postUnicodeChunk(pid, wid, cur, params.syntheticTag, function () { return !checkPerStepSafety(); });
    if (r.anyPosted) anyPosted = true;
    cur = "";
    if (!r.ok) return textFail(r);
    $.NSThread.sleepForTimeInterval(0.008);
    return null;
  }

  try {
    while (i < text.length) {
      var ch = text.charAt(i);
      if (ch === CR || ch === LF || ch === TAB) {
        var flushErr = flushRun();
        if (flushErr) return flushErr;
        if (ch === CR && i + 1 < text.length && text.charAt(i + 1) === LF) i += 1;
        var keyPreErr = checkPerStepSafety();
        if (keyPreErr) return textFail(keyPreErr);
        var keyCode = ch === TAB ? 48 : 36;
        var kRes = postRawKeyCode(pid, wid, keyCode, 0, params.syntheticTag, function () { return !checkPerStepSafety(); });
        if (kRes.anyPosted) anyPosted = true;
        if (!kRes.ok) return textFail(kRes);
        $.NSThread.sleepForTimeInterval(0.008);
        i += 1;
        continue;
      }
      var code = text.charCodeAt(i);
      var nextCode = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      var unitLen = (code >= 0xd800 && code <= 0xdbff && nextCode >= 0xdc00 && nextCode <= 0xdfff) ? 2 : 1;
      if (cur.length + unitLen > 16) {
        var chunkErr = flushRun();
        if (chunkErr) return chunkErr;
      }
      cur += text.slice(i, i + unitLen);
      i += unitLen;
    }
    var tailErr = flushRun();
    if (tailErr) return tailErr;
  } catch (textErr) {
    return textFail({ reason: "text_post_exception" });
  }

  return { delivered: true, wid: wid, deliveryScope: deliveryScope };
}

function handleDropAppSnapshots(params) {
  var pid = Number(params.pid || 0);
  var snapshotIds = Array.isArray(params.snapshotIds) ? params.snapshotIds : [];
  for (var i = 0; i < snapshotIds.length; i++) {
    delete retainedSnapshots[String(snapshotIds[i])];
  }
  if (pid > 0) {
    for (var k in retainedSnapshots) {
      if (retainedSnapshots[k] && retainedSnapshots[k].pid === pid) {
        delete retainedSnapshots[k];
      }
    }
    for (var rk in retainedResolvedTargets) {
      if (retainedResolvedTargets[rk] && retainedResolvedTargets[rk].pid === pid) {
        delete retainedResolvedTargets[rk];
      }
    }
  }
  var nextOrder = [];
  for (var m = 0; m < retainedOrder.length; m++) {
    var sid = retainedOrder[m];
    if (retainedSnapshots[sid]) nextOrder.push(sid);
  }
  retainedOrder = nextOrder;
  var nextResolvedOrder = [];
  for (var rm = 0; rm < retainedResolvedOrder.length; rm++) {
    var rtid = retainedResolvedOrder[rm];
    if (retainedResolvedTargets[rtid]) nextResolvedOrder.push(rtid);
  }
  retainedResolvedOrder = nextResolvedOrder;
  return { ok: true };
}

var JXA_PROMPT_MAX_ENTRIES = 32;
var JXA_USER_NOTIFICATION_MAX_NODES = 200;
var JXA_USER_NOTIFICATION_BUDGET_MS = 150;
var jxaSecurityPromptSeq = 0;
var jxaConsentLabelCache = null;
var jxaProcPidPathBound = false;

function ensureProcPidPathBound() {
  if (jxaProcPidPathBound) return true;
  try {
    if (typeof $.proc_pidpath !== "function") {
      ObjC.bindFunction("proc_pidpath", ["int", ["int", "void*", "unsigned int"]]);
    }
    jxaProcPidPathBound = typeof $.proc_pidpath === "function";
  } catch (e) {
    jxaProcPidPathBound = false;
  }
  return jxaProcPidPathBound;
}

function normalizeConsentButtonText(raw) {
  return String(raw || "")
    .replace(/\u2019|\u2018/g, "'")
    .replace(/\u201C|\u201D/g, '"')
    .trim()
    .toLowerCase();
}

function loadJxaConsentButtonLabels() {
  if (jxaConsentLabelCache) return jxaConsentLabelCache;
  var labels = {};
  var count = 0;
  var tccPrefixes = [
    "REQUEST_ACCESS_ALLOW",
    "REQUEST_ACCESS_DENY",
    "REQUEST_ACCESS_DONT_ALLOW",
    "REQUEST_ACCESS_FULL_",
    "REQUEST_ACCESS_LIMITED_",
    "REQUEST_ACCESS_ADD_",
    "REQUEST_ACCESS_SESSION_",
    "NOTIFY_BUTTON_",
    "REQUEST_LIMITED_AUTHORIZATION_BUTTON_",
  ];
  var neExact = { ALLOW_BUTTON: true, DONT_ALLOW_BUTTON: true };
  var sources = [
    {
      paths: [
        "/System/Library/PrivateFrameworks/TCC.framework/Versions/A/Resources/Localizable.loctable",
        "/System/Library/PrivateFrameworks/TCC.framework/Resources/Localizable.loctable",
      ],
      matchKey: function (k) {
        for (var i = 0; i < tccPrefixes.length; i++) {
          if (k.indexOf(tccPrefixes[i]) === 0) return true;
        }
        return false;
      },
    },
    {
      paths: [
        "/System/Library/Frameworks/NetworkExtension.framework/Versions/A/Resources/Localizable.loctable",
        "/System/Library/Frameworks/NetworkExtension.framework/Resources/Localizable.loctable",
      ],
      matchKey: function (k) {
        return Boolean(neExact[k]);
      },
    },
  ];
  for (var sIdx = 0; sIdx < sources.length; sIdx++) {
    var src = sources[sIdx];
    for (var pIdx = 0; pIdx < src.paths.length; pIdx++) {
      try {
        var data = $.NSData.dataWithContentsOfFile(src.paths[pIdx]);
        if (!data || (typeof data.isNil === "function" && data.isNil())) continue;
        var plist = $.NSPropertyListSerialization.propertyListWithDataOptionsFormatError(data, 0, null, null);
        if (!plist || (typeof plist.isNil === "function" && plist.isNil())) continue;
        var localeKeys = plist.allKeys;
        var lCount = localeKeys ? Number(localeKeys.count) : 0;
        for (var li = 0; li < lCount; li++) {
          var lKey = localeKeys.objectAtIndex(li);
          var dict = plist.objectForKey(lKey);
          if (!dict || (typeof dict.isNil === "function" && dict.isNil())) continue;
          var dKeys = dict.allKeys;
          var kCount = dKeys ? Number(dKeys.count) : 0;
          for (var ki = 0; ki < kCount; ki++) {
            var keyNs = dKeys.objectAtIndex(ki);
            var keyStr = String(ObjC.unwrap(keyNs) || "");
            if (!src.matchKey(keyStr)) continue;
            var valRaw = ObjC.unwrap(dict.objectForKey(keyNs));
            if (typeof valRaw !== "string") continue;
            if (valRaw.indexOf("%@") >= 0 || valRaw.indexOf("%ld") >= 0 || valRaw.indexOf("%d") >= 0) continue;
            var norm = normalizeConsentButtonText(valRaw);
            if (norm && norm.length <= 64 && !labels[norm]) {
              labels[norm] = true;
              count += 1;
            }
          }
        }
        break;
      } catch (e) {}
    }
  }
  jxaConsentLabelCache = { loaded: count > 0, labels: labels };
  return jxaConsentLabelCache;
}

function isJxaSessionScreenLocked() {
  try {
    var s = $.CGSessionCopyCurrentDictionary();
    if (!s) return false;
    var d = ObjC.castRefToObject(s);
    if (!d) return false;
    return Boolean(ObjC.unwrap(d.objectForKey("CGSSessionScreenIsLocked")));
  } catch (e) {
    return false;
  }
}

function getJxaExecutablePath(pid) {
  if (!(pid > 0) || !ensureProcPidPathBound()) return null;
  try {
    var buf = $.NSMutableData.dataWithLength(4096);
    var len = Number($.proc_pidpath(pid, buf.mutableBytes, 4096));
    if (len > 0) {
      var sub = buf.subdataWithRange($.NSMakeRange(0, len));
      var str = ObjC.unwrap($.NSString.alloc.initWithDataEncoding(sub, $.NSUTF8StringEncoding));
      return typeof str === "string" && str.length > 0 ? str : null;
    }
  } catch (e) {}
  return null;
}

function getJxaProcessToken(pid, runApp) {
  try {
    var app = runApp || $.NSRunningApplication.runningApplicationWithProcessIdentifier(pid);
    if (app && !app.isNil() && app.launchDate && !app.launchDate.isNil()) {
      var ts = Number(app.launchDate.timeIntervalSince1970);
      if (Number.isFinite(ts) && ts > 0) {
        return pid + ":" + ts.toFixed(6);
      }
    }
  } catch (e) {}
  return null;
}

function sameProcessTokenLoose(expectedToken, actualToken, pid) {
  if (!expectedToken) return true;
  if (!actualToken) return false;
  if (String(expectedToken) === String(actualToken)) return true;
  var expParts = String(expectedToken).split(":");
  var actParts = String(actualToken).split(":");
  if (Number(expParts[0]) !== Number(pid) || Number(actParts[0]) !== Number(pid)) return false;
  var expSec = Number(expParts[1]);
  var actSec = Number(actParts[1]);
  if (!Number.isFinite(expSec) || !Number.isFinite(actSec)) return false;
  return Math.abs(expSec - actSec) <= 2.0;
}

function resolveJxaPidIdentity(pid) {
  var runApp = null;
  var bundleId = null;
  var execName = null;
  try {
    runApp = $.NSRunningApplication.runningApplicationWithProcessIdentifier(pid);
    if (runApp && !runApp.isNil()) {
      if (runApp.bundleIdentifier && !runApp.bundleIdentifier.isNil()) {
        bundleId = String(ObjC.unwrap(runApp.bundleIdentifier) || "") || null;
      }
      if (runApp.executableURL && !runApp.executableURL.isNil() && runApp.executableURL.lastPathComponent) {
        execName = String(ObjC.unwrap(runApp.executableURL.lastPathComponent) || "") || null;
      }
    }
  } catch (e) {}
  if (!bundleId || !execName) {
    var p = getJxaExecutablePath(pid);
    if (p) {
      if (!execName) {
        var slashIdx = p.lastIndexOf("/");
        execName = slashIdx >= 0 ? p.slice(slashIdx + 1) : p;
      }
      if (!bundleId) {
        try {
          var url = $.NSURL.fileURLWithPath(p);
          for (var depth = 0; depth < 4 && url; depth++) {
            url = url.URLByDeletingLastPathComponent;
            var ext = url.pathExtension ? String(ObjC.unwrap(url.pathExtension) || "").toLowerCase() : "";
            if (ext === "app" || ext === "bundle" || ext === "xpc") {
              var b = $.NSBundle.bundleWithURL(url);
              if (b && !b.isNil() && b.bundleIdentifier && !b.bundleIdentifier.isNil()) {
                bundleId = String(ObjC.unwrap(b.bundleIdentifier) || "") || null;
                break;
              }
            }
          }
        } catch (eB) {}
      }
    }
  }
  var appAlive = Boolean(
    (runApp && !runApp.isNil() && !Boolean(runApp.terminated)) ||
      ((!runApp || runApp.isNil()) && execName)
  );
  return {
    alive: appAlive,
    bundleId: bundleId,
    execName: execName,
    processToken: appAlive ? getJxaProcessToken(pid, runApp) : null,
  };
}

function inspectJxaUserNotificationCenterWindow(pid, wid, consentCache) {
  if (!$.AXIsProcessTrusted() || !hasAxGetWindowFn) {
    return "unknown_consent";
  }
  var appEl = $.AXUIElementCreateApplication(pid);
  var wins = readAttr(appEl, "AXWindows");
  if (!wins || typeof wins.count === "undefined") {
    return "unknown_consent";
  }
  var count = Number(wins.count);
  var targetWin = null;
  for (var wi = 0; wi < count; wi++) {
    var cand = wins.objectAtIndex(wi);
    if (getAxWindowId(cand) === wid) {
      targetWin = cand;
      break;
    }
  }
  if (!targetWin) return "unknown_consent";

  var startMs = Date.now();
  var queue = [targetWin];
  var visited = 0;
  var buttonCount = 0;
  var allButtonsReadable = true;
  var matchedConsent = false;

  while (queue.length > 0) {
    if (Date.now() - startMs > JXA_USER_NOTIFICATION_BUDGET_MS) {
      return "unknown_consent";
    }
    if (visited >= JXA_USER_NOTIFICATION_MAX_NODES) {
      return "unknown_consent";
    }
    var node = queue.shift();
    visited += 1;
    var role = readStr(node, "AXRole");
    if (!role) return "unknown_consent";
    var subroleResult = readAttrWithCode(node, "AXSubrole");
    if (subroleResult.code !== 0 && subroleResult.code !== -25205 && subroleResult.code !== -25212) return "unknown_consent";
    var subrole = subroleResult.val ? String(ObjC.unwrap(subroleResult.val)) : "";
    if (role === "AXSecureTextField" || subrole === "AXSecureTextField") {
      return "tcc";
    }
    if (role === "AXButton") {
      buttonCount += 1;
      var label = readStr(node, "AXTitle") || readStr(node, "AXDescription");
      if (label && label.trim()) {
        var norm = normalizeConsentButtonText(label);
        if (consentCache.labels[norm]) {
          matchedConsent = true;
        }
      } else {
        allButtonsReadable = false;
      }
    }
    var childrenResult = readAttrWithCode(node, "AXChildren");
    if (childrenResult.code !== 0 && childrenResult.code !== -25205 && childrenResult.code !== -25212) {
      return "unknown_consent";
    }
    var children = childrenResult.val;
    if (childrenResult.code === 0 && (!children || typeof children.count === "undefined")) return "unknown_consent";
    if (children && typeof children.count !== "undefined") {
      var cc = Number(children.count);
      for (var ci = 0; ci < cc; ci++) {
        queue.push(children.objectAtIndex(ci));
      }
    }
  }

  if (matchedConsent) return "tcc";
  if (!consentCache.loaded || !allButtonsReadable || buttonCount <= 0) {
    return "unknown_consent";
  }
  return null;
}

function classifyJxaSecurityPromptWindow(pid, wid, identity, consentCache) {
  var bid = identity.bundleId;
  var exec = identity.execName;
  if (bid === "com.apple.SecurityAgent" || exec === "SecurityAgent") return "security_agent";
  if (bid === "com.apple.accessibility.universalAccessAuthWarn" || exec === "universalAccessAuthWarn") {
    return "accessibility_consent";
  }
  if (bid === "com.apple.LocalAuthentication.UIAgent" || exec === "coreautha") return "local_authentication";
  if (bid === "com.apple.coreservices.uiagent" || exec === "CoreServicesUIAgent") return "gatekeeper";
  if (bid === "com.apple.CoreLocationAgent" || exec === "CoreLocationAgent") return "location_consent";
  if (bid === "com.apple.UserNotificationCenter" || exec === "UserNotificationCenter") {
    return inspectJxaUserNotificationCenterWindow(pid, wid, consentCache);
  }
  return null;
}

function handleSecurityPromptProbe() {
  jxaSecurityPromptSeq += 1;
  var seq = jxaSecurityPromptSeq;
  var frontPid = null;
  try {
    var fApp = $.NSWorkspace.sharedWorkspace.frontmostApplication;
    if (fApp && !fApp.isNil()) {
      var fp = Number(fApp.processIdentifier);
      if (fp > 0) frontPid = fp;
    }
  } catch (eFront) {}

  if (isJxaSessionScreenLocked()) {
    return {
      seq: seq,
      status: "unknown",
      reason: "locked",
      frontmostPid: frontPid,
      entries: [],
    };
  }

  var cgRef = null;
  try {
    cgRef = $.CGWindowListCopyWindowInfo(
      $.kCGWindowListOptionOnScreenOnly | $.kCGWindowListExcludeDesktopElements,
      0
    );
  } catch (eCg) {
    cgRef = null;
  }
  if (!cgRef) {
    return {
      seq: seq,
      status: "unknown",
      reason: "inventory_unavailable",
      frontmostPid: frontPid,
      entries: [],
    };
  }
  var cgList = null;
  var rawArr = null;
  try {
    cgList = ObjC.castRefToObject(cgRef);
    rawArr = cgList ? ObjC.deepUnwrap(cgList) : null;
  } finally {
    try {
      $.CFRelease(cgRef);
    } catch (eRel) {}
  }
  if (!Array.isArray(rawArr)) {
    return {
      seq: seq,
      status: "unknown",
      reason: "inventory_unavailable",
      frontmostPid: frontPid,
      entries: [],
    };
  }

  var consentCache = loadJxaConsentButtonLabels();
  var idCache = {};
  var entries = [];

  for (var i = 0; i < rawArr.length; i++) {
    var w = rawArr[i];
    if (!w) continue;
    var pid = Number(w.kCGWindowOwnerPID || 0);
    var wid = Number(w.kCGWindowNumber || 0);
    var b = w.kCGWindowBounds;
    if (!(pid > 0) || !(wid > 0) || !b) continue;
    var bw = Number(b.Width || b.width || 0);
    var bh = Number(b.Height || b.height || 0);
    if (!(bw >= 1) || !(bh >= 1)) continue;
    var alpha = w.kCGWindowAlpha !== undefined ? Number(w.kCGWindowAlpha) : 1.0;
    if (!(alpha > 0.01)) continue;
    if (w.kCGWindowIsOnscreen === false || w.kCGWindowIsOnscreen === 0) continue;

    var ident = idCache[pid];
    if (!ident) {
      ident = resolveJxaPidIdentity(pid);
      idCache[pid] = ident;
    }

    var kind = classifyJxaSecurityPromptWindow(pid, wid, ident, consentCache);
    if (!kind) continue;

    if (entries.length >= JXA_PROMPT_MAX_ENTRIES) {
      return {
        seq: seq,
        status: "unknown",
        reason: "budget_exceeded",
        frontmostPid: frontPid,
        entries: [],
      };
    }

    entries.push({
      pid: pid,
      processToken: ident.processToken || null,
      windowId: wid,
      kind: kind,
      boundsPt: {
        x: Number(b.X !== undefined ? b.X : b.x || 0),
        y: Number(b.Y !== undefined ? b.Y : b.y || 0),
        width: bw,
        height: bh,
      },
    });
  }

  return {
    seq: seq,
    status: "complete",
    reason: null,
    frontmostPid: frontPid,
    entries: entries,
  };
}

function pointInsideRectPt(pt, rect) {
  if (!pt || !rect) return false;
  var x = Number(pt.x);
  var y = Number(pt.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
  return x >= rect.x && x <= rect.x + rect.width && y >= rect.y && y <= rect.y + rect.height;
}

function evaluateJxaSecurityPromptGuard(target) {
  var state = handleSecurityPromptProbe();
  var entries = Array.isArray(state.entries) ? state.entries : [];
  var t = target || {};
  var targetPid = Number(t.pid || 0) > 0 ? Number(t.pid) : null;
  var targetWid = Number(t.windowId || 0) > 0 ? Number(t.windowId) : null;
  var requiresFg = Boolean(t.requiresForegroundFocus || t.globalKeyboard);
  var pts = [];
  if (t.pointPt) pts.push(t.pointPt);
  if (t.dragStartPt) pts.push(t.dragStartPt);
  if (t.dragEndPt) pts.push(t.dragEndPt);

  var matched = [];
  for (var i = 0; i < entries.length; i++) {
    var entry = entries[i];
    var hitReason = null;
    if (targetWid !== null && entry.windowId === targetWid) {
      hitReason = "target_window_id";
    } else if (targetPid !== null && entry.pid === targetPid) {
      hitReason = "target_pid";
    } else if (requiresFg && state.frontmostPid !== null && entry.pid === state.frontmostPid) {
      hitReason = "frontmost_security_prompt";
    } else {
      for (var pi = 0; pi < pts.length; pi++) {
        if (pointInsideRectPt(pts[pi], entry.boundsPt)) {
          hitReason = "coordinate_overlap";
          break;
        }
      }
    }
    if (hitReason) {
      matched.push({
        pid: entry.pid,
        windowId: entry.windowId,
        kind: entry.kind,
        hitReason: hitReason,
      });
    }
  }

  if (matched.length > 0) {
    return {
      ok: false,
      delivered: false,
      verified: false,
      code: "SECURITY_PROMPT_PROTECTED",
      fatal: true,
      deliveryState: "not_sent",
      reason: matched[0].hitReason,
      securityPrompt: {
        code: "SECURITY_PROMPT_PROTECTED",
        source: "jxa",
        seq: state.seq,
        matchedEntries: matched,
      },
    };
  }
  if (state.status !== "complete") {
    return {
      ok: false,
      delivered: false,
      verified: false,
      code: "SECURITY_PROMPT_UNVERIFIED",
      fatal: true,
      deliveryState: "not_sent",
      reason: state.reason || "unverified",
      securityPrompt: {
        code: "SECURITY_PROMPT_UNVERIFIED",
        source: "jxa",
        seq: state.seq,
        reason: state.reason || "unverified",
      },
    };
  }
  return { ok: true, state: state };
}

function requireExactElementWindowOwnership(el, preferredWinEl, requiredWid) {
  var reqWid = Number(requiredWid || 0);
  if (!(reqWid > 0)) return { ok: true, effectiveWid: 0 };
  var own = verifyElementWindowOwnership(el, preferredWinEl, reqWid);
  if (!own.ok || !(own.effectiveWid > 0) || own.effectiveWid !== reqWid) {
    return { ok: false, effectiveWid: own.effectiveWid || 0, reason: "WINDOW_ROUTE_UNPROVEN" };
  }
  return { ok: true, effectiveWid: own.effectiveWid, ownerWin: own.ownerWin };
}

function getPidOnScreenWindowMap(pid) {
  var cgRef = null;
  try {
    cgRef = $.CGWindowListCopyWindowInfo(
      $.kCGWindowListOptionOnScreenOnly | $.kCGWindowListExcludeDesktopElements,
      0
    );
  } catch (e) {
    return { complete: false, windows: [], byId: {} };
  }
  if (!cgRef) return { complete: false, windows: [], byId: {} };
  var cgList = null;
  var rawArr = null;
  try {
    cgList = ObjC.castRefToObject(cgRef);
    rawArr = cgList ? ObjC.deepUnwrap(cgList) : null;
  } finally {
    try {
      $.CFRelease(cgRef);
    } catch (eRel) {}
  }
  if (!Array.isArray(rawArr)) return { complete: false, windows: [], byId: {} };
  var windows = [];
  var byId = {};
  for (var i = 0; i < rawArr.length; i++) {
    var w = rawArr[i];
    if (!w) continue;
    var wPid = Number(w.kCGWindowOwnerPID || 0);
    var wid = Number(w.kCGWindowNumber || 0);
    if (wPid !== pid || !(wid > 0)) continue;
    var b = w.kCGWindowBounds;
    var bw = b ? Number(b.Width || b.width || 0) : 0;
    var bh = b ? Number(b.Height || b.height || 0) : 0;
    var alpha = w.kCGWindowAlpha !== undefined ? Number(w.kCGWindowAlpha) : 1.0;
    if (!(bw >= 1) || !(bh >= 1) || !(alpha > 0.01)) continue;
    if (w.kCGWindowIsOnscreen === false || w.kCGWindowIsOnscreen === 0) continue;
    var layer = Number(w.kCGWindowLayer || 0);
    var rec = { wid: wid, layer: layer };
    windows.push(rec);
    byId[wid] = rec;
  }
  return { complete: true, windows: windows, byId: byId };
}

function verifyTargetWindowInteractable(appEl, pid, targetWid) {
  var reqWid = Number(targetWid || 0);
  if (!(reqWid > 0)) return { ok: false, reason: "WINDOW_ROUTE_UNPROVEN" };
  var wins = readAttr(appEl, "AXWindows");
  var winEl = null;
  if (wins && typeof wins.count !== "undefined") {
    var wc = Number(wins.count);
    for (var i = 0; i < wc; i++) {
      var w = wins.objectAtIndex(i);
      if (getAxWindowId(w) === reqWid) {
        winEl = w;
        break;
      }
    }
  }
  if (!winEl) {
    return { ok: false, reason: "WINDOW_NOT_FOUND" };
  }
  if (readBool(winEl, "AXMinimized") === true) {
    return { ok: false, reason: "WINDOW_MINIMIZED" };
  }
  var onScreen = getPidOnScreenWindowMap(pid);
  if (!onScreen.complete) {
    return { ok: false, reason: "WINDOW_INVENTORY_UNAVAILABLE" };
  }
  if (!onScreen.byId[reqWid]) {
    return { ok: false, reason: "WINDOW_OFFSCREEN_OR_OTHER_SPACE" };
  }
  var focusedWin = readAttr(appEl, "AXFocusedWindow");
  if (focusedWin) {
    var fWid = getAxWindowId(focusedWin);
    if (fWid > 0 && fWid !== reqWid) {
      var fModal = readBool(focusedWin, "AXModal");
      var fSubrole = readStr(focusedWin, "AXSubrole");
      if (fModal === true || fSubrole === "AXDialog" || fSubrole === "AXSystemDialog") {
        return { ok: false, reason: "WINDOW_MODAL_BLOCKED" };
      }
    }
  }
  return { ok: true, winEl: winEl, onScreen: onScreen };
}

function verifyWindowKeyDispatch(appEl, pid, requiredWid, expectedProcessToken) {
  var ident = resolveJxaPidIdentity(pid);
  if (expectedProcessToken && !sameProcessTokenLoose(expectedProcessToken, ident.processToken, pid)) {
    return { ok: false, reason: "PROCESS_TOKEN_MISMATCH" };
  }
  var reqWid = Number(requiredWid || 0);
  if (!(reqWid > 0)) {
    return { ok: true, deliveryScope: "pid_target" };
  }
  var inter = verifyTargetWindowInteractable(appEl, pid, reqWid);
  if (!inter.ok) {
    return inter;
  }

  var focusedWin = readAttr(appEl, "AXFocusedWindow");
  var focusedWid = focusedWin ? getAxWindowId(focusedWin) : 0;
  if (focusedWid === reqWid) {
    return { ok: true, deliveryScope: "pid_proven_window", proof: "focused_window" };
  }
  if (focusedWid > 0 && focusedWid !== reqWid) {
    return { ok: false, reason: "WINDOW_FOCUS_CONFLICT" };
  }

  // Calibration Revision #2: AXFocusedWindow unavailable -> require BOTH:
  // (a) complete on-screen window inventory with NO conflicting normal/focusable window for this PID, AND
  // (b) live AXFocusedUIElement resolves cleanly to requiredWid.
  var otherFocusableCount = 0;
  for (var wi = 0; wi < inter.onScreen.windows.length; wi++) {
    var cand = inter.onScreen.windows[wi];
    if (cand.wid !== reqWid && cand.layer === 0) {
      otherFocusableCount += 1;
    }
  }
  if (!inter.onScreen.complete || otherFocusableCount > 0) {
    return { ok: false, reason: "WINDOW_ROUTE_UNPROVEN" };
  }
  var focusEl = readAttr(appEl, "AXFocusedUIElement");
  var own = focusEl ? requireExactElementWindowOwnership(focusEl, inter.winEl, reqWid) : { ok: false };
  if (!own.ok) {
    return { ok: false, reason: "WINDOW_ROUTE_UNPROVEN" };
  }
  return { ok: true, deliveryScope: "pid_proven_window", proof: "single_window_plus_focused_element" };
}

function normalizeJxaMenuLabel(raw) {
  if (typeof raw !== "string") return "";
  return raw.trim().normalize("NFC").replace(/\.\.\./g, "\u2026");
}

function verifyInvokeMenuContext(pid, reqWid, expectedProcessToken) {
  if (!isJxaEventPostTrusted()) {
    return {
      ok: false,
      delivered: false,
      verified: false,
      deliveryState: "not_sent",
      code: "MENU_CONTEXT_UNPROVEN",
      reason: "jxa_accessibility_untrusted",
      wid: reqWid || null
    };
  }
  var procIdent = resolveJxaPidIdentity(pid);
  if (!procIdent.alive || (expectedProcessToken && !sameProcessTokenLoose(expectedProcessToken, procIdent.processToken, pid))) {
    return {
      ok: false,
      delivered: false,
      verified: false,
      deliveryState: "not_sent",
      code: "MENU_CONTEXT_UNPROVEN",
      reason: "process_mismatch",
      wid: reqWid || null
    };
  }
  var appEl = $.AXUIElementCreateApplication(pid);
  var fwRes = readAttrWithCode(appEl, "AXFocusedWindow");
  var focusedWid = fwRes.val ? getAxWindowId(fwRes.val) : 0;
  if (!fwRes.val || !(focusedWid > 0) || focusedWid !== reqWid) {
    return {
      ok: false,
      delivered: false,
      verified: false,
      deliveryState: "not_sent",
      code: "MENU_CONTEXT_UNPROVEN",
      reason: "focused_window_mismatch",
      wid: focusedWid || null
    };
  }
  var guard = evaluateJxaSecurityPromptGuard({
    routeKind: "ax",
    pid: pid,
    windowId: reqWid
  });
  if (!guard.ok) {
    return guard;
  }
  return {
    ok: true,
    appEl: appEl,
    processToken: procIdent.processToken || null
  };
}

function collectDirectMenuLevelItems(containerEl, state) {
  var items = [];
  var chRes = readAttrWithCode(containerEl, "AXChildren");
  if (chRes.code !== 0 && !chRes.val) {
    return { ok: false, reason: "ax_children_error", code: chRes.code, items: [] };
  }
  var rawCount = chRes.val ? Number(chRes.val.count || 0) : 0;
  for (var i = 0; i < rawCount; i++) {
    if (state.visited >= state.maxNodes || (Date.now() - state.startMs) >= state.budgetMs) {
      return { ok: false, reason: "menu_traversal_budget_exceeded", items: items };
    }
    var child = chRes.val.objectAtIndex(i);
    state.visited += 1;
    var role = readStr(child, "AXRole");
    if (role === "AXMenu") {
      // Unwrap unnamed AXMenu wrapper layer between parent bar/item and sibling menu items
      var innerRes = readAttrWithCode(child, "AXChildren");
      if (innerRes.val) {
        var innerCount = Number(innerRes.val.count || 0);
        for (var j = 0; j < innerCount; j++) {
          if (state.visited >= state.maxNodes || (Date.now() - state.startMs) >= state.budgetMs) {
            return { ok: false, reason: "menu_traversal_budget_exceeded", items: items };
          }
          var innerChild = innerRes.val.objectAtIndex(j);
          state.visited += 1;
          items.push(innerChild);
        }
      }
    } else {
      items.push(child);
    }
  }
  return { ok: true, items: items };
}

function handleInvokeMenu(params) {
  var pid = Number(params.pid || 0);
  var reqWid = Number(params.windowId || 0);
  var pathSegs = Array.isArray(params.path) ? params.path : [];
  if (!(pid > 0) || !(reqWid > 0) || pathSegs.length < 2 || pathSegs.length > 6) {
    return {
      delivered: false,
      verified: false,
      deliveryState: "not_sent",
      code: "INVALID_ARGS",
      reason: "invalid_invoke_menu_params",
      wid: reqWid || null
    };
  }
  var expectedToken = params.expectedProcessToken ? String(params.expectedProcessToken) : null;
  var ctx = verifyInvokeMenuContext(pid, reqWid, expectedToken);
  if (!ctx.ok) {
    return ctx;
  }

  var mbRes = readAttrWithCode(ctx.appEl, "AXMenuBar");
  if (!mbRes.val) {
    return {
      delivered: false,
      verified: false,
      deliveryState: "not_sent",
      code: "MENU_PATH_NOT_FOUND",
      reason: "menu_bar_unavailable",
      wid: reqWid
    };
  }

  var budgetMs = Number(params.budgetMs) > 0 ? Math.min(450, Number(params.budgetMs)) : 450;
  var state = {
    visited: 0,
    maxNodes: 200,
    startMs: Date.now(),
    budgetMs: budgetMs
  };
  var currentContainer = mbRes.val;
  var leafEl = null;

  for (var segIdx = 0; segIdx < pathSegs.length; segIdx++) {
    var wantNorm = normalizeJxaMenuLabel(pathSegs[segIdx]);
    if (!wantNorm) {
      return {
        delivered: false,
        verified: false,
        deliveryState: "not_sent",
        code: "INVALID_ARGS",
        reason: "empty_menu_segment",
        wid: reqWid
      };
    }
    var level = collectDirectMenuLevelItems(currentContainer, state);
    if (!level.ok) {
      return {
        delivered: false,
        verified: false,
        deliveryState: "not_sent",
        code: "MENU_PATH_NOT_FOUND",
        reason: level.reason || "menu_level_unreadable",
        wid: reqWid
      };
    }
    var matches = [];
    for (var k = 0; k < level.items.length; k++) {
      var cand = level.items[k];
      var titleNorm = normalizeJxaMenuLabel(readStr(cand, "AXTitle"));
      var descNorm = titleNorm ? "" : normalizeJxaMenuLabel(readStr(cand, "AXDescription"));
      var candNorm = titleNorm || descNorm;
      if (candNorm && candNorm === wantNorm) {
        matches.push(cand);
      }
    }
    if (matches.length === 0) {
      return {
        delivered: false,
        verified: false,
        deliveryState: "not_sent",
        code: "MENU_PATH_NOT_FOUND",
        reason: "segment_not_found",
        segmentIndex: segIdx,
        wid: reqWid
      };
    }
    if (matches.length > 1) {
      return {
        delivered: false,
        verified: false,
        deliveryState: "not_sent",
        code: "MENU_PATH_AMBIGUOUS",
        reason: "ambiguous_sibling_match",
        segmentIndex: segIdx,
        matchCount: matches.length,
        wid: reqWid
      };
    }
    var chosen = matches[0];
    if (segIdx < pathSegs.length - 1) {
      if (readBool(chosen, "AXEnabled") === false) {
        return {
          delivered: false,
          verified: false,
          deliveryState: "not_sent",
          code: "MENU_DISABLED",
          reason: "menu_branch_disabled",
          segmentIndex: segIdx,
          wid: reqWid
        };
      }
      currentContainer = chosen;
    } else {
      leafEl = chosen;
    }
  }

  var leafRole = readStr(leafEl, "AXRole");
  if (leafRole !== "AXMenuItem") {
    return {
      delivered: false,
      verified: false,
      deliveryState: "not_sent",
      code: "MENU_ACTION_UNSUPPORTED",
      reason: "leaf_not_menu_item",
      role: leafRole || null,
      wid: reqWid
    };
  }
  if (readBool(leafEl, "AXEnabled") === false) {
    return {
      delivered: false,
      verified: false,
      deliveryState: "not_sent",
      code: "MENU_DISABLED",
      reason: "menu_item_disabled",
      wid: reqWid
    };
  }
  var leafActions = getActionNames(leafEl);
  if (leafActions.indexOf("AXPress") < 0) {
    return {
      delivered: false,
      verified: false,
      deliveryState: "not_sent",
      code: "MENU_ACTION_UNSUPPORTED",
      reason: "ax_press_unsupported",
      wid: reqWid
    };
  }

  // Final immediate pre-press verification: identity, focused window, security prompt, enabled state.
  var prePressCtx = verifyInvokeMenuContext(pid, reqWid, ctx.processToken || expectedToken);
  if (!prePressCtx.ok) {
    return prePressCtx;
  }
  var recheckRole = readAttrWithCode(leafEl, "AXRole");
  if (recheckRole.code === -25202 || !recheckRole.val) {
    return {
      delivered: false,
      verified: false,
      deliveryState: "not_sent",
      code: recheckRole.code === -25202 ? "MENU_PATH_NOT_FOUND" : "MENU_ACTION_UNSUPPORTED",
      reason: recheckRole.code === -25202 ? "menu_item_destroyed" : "leaf_not_menu_item",
      wid: reqWid
    };
  }
  if (unwrapStr(recheckRole.val) !== "AXMenuItem") {
    return {
      delivered: false,
      verified: false,
      deliveryState: "not_sent",
      code: "MENU_ACTION_UNSUPPORTED",
      reason: "leaf_not_menu_item",
      wid: reqWid
    };
  }
  if (readBool(leafEl, "AXEnabled") === false) {
    return {
      delivered: false,
      verified: false,
      deliveryState: "not_sent",
      code: "MENU_DISABLED",
      reason: "menu_item_disabled",
      wid: reqWid
    };
  }
  if (getActionNames(leafEl).indexOf("AXPress") < 0) {
    return {
      delivered: false,
      verified: false,
      deliveryState: "not_sent",
      code: "MENU_ACTION_UNSUPPORTED",
      reason: "ax_press_unsupported",
      wid: reqWid
    };
  }

  try {
    if (typeof $.AXUIElementSetMessagingTimeout === "function") {
      $.AXUIElementSetMessagingTimeout(leafEl, 0.8);
    }
  } catch (e) {}

  var err = Number($.AXUIElementPerformAction(leafEl, $("AXPress")));
  if (err === 0) {
    return {
      delivered: true,
      verified: false,
      deliveryState: "delivered",
      method: "ax_press",
      route: "invoke_menu:ax_press",
      wid: reqWid,
      role: "AXMenuItem",
      reason: "ok",
      code: 0
    };
  }
  var notSentReason = AX_PERFORM_ACTION_DEFINITE_NOT_SENT[String(err)] || null;
  if (notSentReason) {
    return {
      delivered: false,
      verified: false,
      deliveryState: "not_sent",
      method: "ax_press",
      wid: reqWid,
      code: notSentReason === "ax_action_unsupported" ? "MENU_ACTION_UNSUPPORTED" : "MENU_CONTEXT_UNPROVEN",
      reason: notSentReason,
      axCode: err
    };
  }
  return {
    delivered: false,
    verified: false,
    deliveryState: "sent_unknown",
    method: "ax_press",
    wid: reqWid,
    reason: err === -25204 ? "ax_cannot_complete" : "ax_outcome_unknown",
    code: err
  };
}

var stdin = $.NSFileHandle.fileHandleWithStandardInput;
var stdout = $.NSFileHandle.fileHandleWithStandardOutput;
var NL = String.fromCharCode(10);
var buf = "";

function sendReply(payload) {
  var line = JSON.stringify(payload) + NL;
  var data = $(line).dataUsingEncoding($.NSUTF8StringEncoding);
  stdout.writeData(data);
}

while (true) {
  var chunkData = stdin.availableData;
  if (!chunkData || Number(chunkData.length) === 0) break;
  var chunkStr = ObjC.unwrap($.NSString.alloc.initWithDataEncoding(chunkData, $.NSUTF8StringEncoding));
  if (!chunkStr) continue;
  buf += chunkStr;
  if (buf.length > MAX_STDIN_BUFFER_CHARS) {
    buf = "";
    continue;
  }
  var idx;
  while ((idx = buf.indexOf(NL)) >= 0) {
    var rawLine = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!rawLine) continue;
    var req = null;
    try {
      req = JSON.parse(rawLine);
      var method = req.method;
      var p = req.params || {};
      var res;
      if (method === "ping") {
        if (p && Number(p.syntheticTag) > 0) SYNTHETIC_EVENT_TAG = Number(p.syntheticTag);
        res = { pong: true, syntheticTag: SYNTHETIC_EVENT_TAG };
      } else if (method === "set_synthetic_tag") {
        SYNTHETIC_EVENT_TAG = Number(p.syntheticTag || 0) || 0;
        res = { ok: true, syntheticTag: SYNTHETIC_EVENT_TAG };
      } else if (method === "permissions") res = handlePermissions();
      else if (method === "security_prompt_probe") res = handleSecurityPromptProbe(p);
      else if (method === "process_info") res = handleProcessInfo(p);
      else if (method === "find_running_app") res = handleFindRunningApp(p);
      else if (method === "frontmost_app") res = handleFrontmostApp();
      else if (method === "restore_frontmost") res = handleRestoreFrontmost(p);
      else if (method === "ensure_manual_ax") res = handleEnsureManualAx(p);
      else if (method === "bind_snapshot") res = handleBindSnapshot(p);
      else if (method === "verify_live_ref") res = handleVerifyLiveRef(p);
      else if (method === "verify_editable_focus") res = handleVerifyEditableFocus(p);
      else if (method === "insert_selected_text") res = handleInsertSelectedText(p);
      else if (method === "scroll") res = handleScroll(p);
      else if (method === "context_menu") res = handleContextMenu(p);
      else if (method === "window_click") res = handleWindowClick(p);
      else if (method === "window_scroll") res = handleWindowScroll(p);
      else if (method === "resolve_action_target") res = handleResolveActionTarget(p);
      else if (method === "press_action_target") res = handlePressActionTarget(p);
      else if (method === "focused_window") res = handleFocusedWindow(p);
      else if (method === "observe_window") res = handleObserveWindow(p);
      else if (method === "window_key") res = handleWindowKey(p);
      else if (method === "window_text") res = handleWindowText(p);
      else if (method === "invoke_menu") res = handleInvokeMenu(p);
      else if (method === "drop_snapshots") res = handleDropAppSnapshots(p);
      else throw new Error("Unknown method: " + method);
      sendReply({ id: req.id, ok: true, result: res });
    } catch (err) {
      sendReply({
        id: req && req.id !== undefined ? req.id : null,
        ok: false,
        error: String((err && err.message) || err || "bridge_error")
      });
    }
  }
}
`;

const MUTATING_AX_BRIDGE_METHODS = new Set([
  "window_click",
  "window_key",
  "window_text",
  "window_scroll",
  "scroll",
  "context_menu",
  "press_action_target",
  "invoke_menu",
  "insert_selected_text",
  "ensure_manual_ax",
  "restore_frontmost",
]);

export class PersistentAxBridge {
  #proc = null;
  #procGen = 0;
  #startingPromise = null;
  #nextId = 1;
  #pending = new Map();
  #sendChain = Promise.resolve();
  #processStartCache = new Map();
  #stdoutBuffer = "";
  #decoder = new StringDecoder("utf8");
  #closed = false;
  #enabled;
  #spawnFn;
  #syntheticEventTag = 0;

  constructor({
    enabled = process.platform === "darwin",
    spawnFn = spawn,
    syntheticEventTag = 0,
  } = {}) {
    this.#enabled = Boolean(enabled && (process.platform === "darwin" || spawnFn !== spawn));
    this.#spawnFn = spawnFn;
    this.#syntheticEventTag = Number(syntheticEventTag) || 0;
  }

  get syntheticEventTag() {
    return this.#syntheticEventTag;
  }

  setSyntheticEventTag(tag) {
    this.#syntheticEventTag = Number(tag) || 0;
    if (this.isRunning) {
      void this.request("set_synthetic_tag", { syntheticTag: this.#syntheticEventTag }, { timeoutMs: 800 }).catch(() => {});
    }
  }

  get configuredEnabled() {
    return this.#enabled;
  }

  get enabled() {
    return Boolean(this.#enabled && !this.#closed);
  }

  get isRunning() {
    return Boolean(this.#proc && this.#proc.exitCode === null && !this.#proc.killed);
  }

  get pid() {
    return this.isRunning ? this.#proc?.pid || null : null;
  }

  #syncRefState() {
    if (!this.#proc) return;
    if (this.#pending.size > 0) {
      this.#proc.ref?.();
      this.#proc.stdout?.ref?.();
    } else {
      this.#proc.stdout?.unref?.();
      this.#proc.unref?.();
    }
  }

  async ensureStarted() {
    if (!this.#enabled || this.#closed) return false;
    if (this.isRunning) return true;
    if (this.#startingPromise) return this.#startingPromise;

    this.#startingPromise = new Promise((resolve) => {
      try {
        const gen = ++this.#procGen;
        const proc = this.#spawnFn("/usr/bin/osascript", ["-l", "JavaScript", "-e", BRIDGE_JXA_SOURCE], {
          stdio: ["pipe", "pipe", "pipe"],
        });
        this.#proc = proc;
        this.#stdoutBuffer = "";
        this.#decoder = new StringDecoder("utf8");

        proc.stdout.on("data", (chunk) => {
          if (this.#proc !== proc || this.#procGen !== gen) return;
          this.#onStdoutData(chunk, gen);
        });
        proc.stderr.on("data", () => {
          // Drain stderr to prevent pipe backpressure
        });
        proc.stdin.on("error", () => {
          // Handled on process close/exit
        });

        const onParentExit = () => {
          try {
            proc.kill("SIGKILL");
          } catch {}
        };
        process.once("exit", onParentExit);
        proc.__cleanupParentExit = () => {
          process.removeListener("exit", onParentExit);
        };

        let handledExit = false;
        const handleExit = (errOrReason) => {
          if (handledExit) return;
          handledExit = true;
          proc.__cleanupParentExit?.();
          const isCurrent = this.#proc === proc && this.#procGen === gen;
          if (isCurrent) {
            this.#proc = null;
            const leftover = this.#decoder.end();
            if (leftover) this.#stdoutBuffer += leftover;
            this.#stdoutBuffer = "";
          }
          const reason =
            errOrReason instanceof Error
              ? errOrReason
              : new Error(`PersistentAxBridge exited (${String(errOrReason ?? "closed")})`);
          for (const [reqId, entry] of this.#pending) {
            if (entry.gen !== gen) continue;
            this.#pending.delete(reqId);
            clearTimeout(entry.timer);
            if (entry.mutating && entry.dispatched) {
              const exitErr = new Error(reason.message);
              exitErr.code = "WRITE_OUTCOME_UNKNOWN";
              exitErr.deliveryState = "sent_unknown";
              exitErr.dispatched = true;
              entry.reject(exitErr);
            } else {
              entry.reject(reason);
            }
          }
          if (isCurrent) {
            this.#syncRefState();
          }
        };

        proc.once("error", (err) => {
          handleExit(err);
          resolve(false);
        });
        proc.once("close", (code, signal) => {
          handleExit(signal || code);
        });

        proc.stdout.unref?.();
        proc.stderr.unref?.();
        proc.stdin.unref?.();
        proc.unref?.();

        // Warmup ping so ObjC frameworks finish loading once on startup (bypasses #sendChain)
        this.#dispatchDirect("ping", { syntheticTag: this.#syntheticEventTag }, { timeoutMs: 3000 })
          .then(() => resolve(true))
          .catch(() => {
            if (this.#proc === proc && this.#procGen === gen) {
              this.#killImmediate("ping_failed");
            }
            resolve(false);
          });
      } catch {
        this.#proc = null;
        resolve(false);
      }
    }).finally(() => {
      this.#startingPromise = null;
    });

    return this.#startingPromise;
  }

  #onStdoutData(chunk, gen = this.#procGen) {
    this.#stdoutBuffer += this.#decoder.write(chunk);
    if (this.#stdoutBuffer.length > MAX_LINE_BUFFER_BYTES) {
      this.#stdoutBuffer = "";
      this.#killImmediate("buffer_overflow");
      return;
    }

    let nl;
    while ((nl = this.#stdoutBuffer.indexOf("\n")) >= 0) {
      const line = this.#stdoutBuffer.slice(0, nl).trim();
      this.#stdoutBuffer = this.#stdoutBuffer.slice(nl + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (!msg || typeof msg !== "object" || Array.isArray(msg) || msg.id === undefined || msg.id === null) {
        continue;
      }
      const entry = this.#pending.get(msg.id);
      if (!entry || entry.gen !== gen) continue;
      this.#pending.delete(msg.id);
      clearTimeout(entry.timer);
      this.#syncRefState();
      if (msg.ok) {
        entry.resolve(msg.result);
      } else {
        entry.reject(new Error(msg.error || "ax_bridge_error"));
      }
    }
  }

  #killImmediate(reason = "killed") {
    const proc = this.#proc;
    const gen = this.#procGen;
    this.#proc = null;
    this.#stdoutBuffer = "";
    this.#decoder = new StringDecoder("utf8");
    if (proc) {
      try {
        proc.stdin?.end();
      } catch {}
      try {
        proc.kill("SIGKILL");
      } catch {}
    }
    const errMsg = `PersistentAxBridge reset (${reason})`;
    for (const [reqId, entry] of this.#pending) {
      if (entry.gen !== gen) continue;
      this.#pending.delete(reqId);
      clearTimeout(entry.timer);
      const entryErr = new Error(errMsg);
      if (entry.mutating && entry.dispatched) {
        entryErr.code = "WRITE_OUTCOME_UNKNOWN";
        entryErr.deliveryState = "sent_unknown";
        entryErr.dispatched = true;
      }
      entry.reject(entryErr);
    }
  }

  request(method, params = {}, { timeoutMs = DEFAULT_CALL_TIMEOUT_MS, beforeWriteCheck = null } = {}) {
    if (!this.#enabled || this.#closed) {
      return Promise.reject(new Error("PersistentAxBridge is disabled or closed"));
    }
    const run = this.#sendChain.then(
      () => this.#dispatchDirect(method, params, { timeoutMs, beforeWriteCheck }),
      () => this.#dispatchDirect(method, params, { timeoutMs, beforeWriteCheck })
    );
    this.#sendChain = run.catch(() => {});
    return run;
  }

  async #dispatchDirect(
    method,
    params = {},
    { timeoutMs = DEFAULT_CALL_TIMEOUT_MS, beforeWriteCheck = null } = {}
  ) {
    if (!this.#enabled || this.#closed) {
      throw new Error("PersistentAxBridge is disabled or closed");
    }
    if (typeof beforeWriteCheck === "function") {
      beforeWriteCheck();
    }
    if (!this.isRunning && method !== "ping") {
      const ok = await this.ensureStarted();
      if (!ok || !this.isRunning) {
        throw new Error("Failed to start PersistentAxBridge");
      }
    }
    if (typeof beforeWriteCheck === "function") {
      beforeWriteCheck();
    }
    if (!this.#proc?.stdin?.writable) {
      throw new Error("PersistentAxBridge stdin not writable");
    }

    const proc = this.#proc;
    const gen = this.#procGen;
    const id = this.#nextId++;
    const mutating = MUTATING_AX_BRIDGE_METHODS.has(method);
    return new Promise((resolve, reject) => {
      const entry = { resolve, reject, timer: null, gen, mutating, dispatched: false };
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        this.#syncRefState();
        const err = new Error(`PersistentAxBridge timeout on ${method} (${timeoutMs}ms)`);
        if (mutating) {
          err.code = "WRITE_OUTCOME_UNKNOWN";
          err.deliveryState = "sent_unknown";
          err.dispatched = true;
        }
        const waitExit =
          mutating && proc && proc.exitCode === null && typeof proc.once === "function"
            ? new Promise((done) => {
                const t = setTimeout(done, 180);
                t.unref?.();
                proc.once("exit", () => {
                  clearTimeout(t);
                  done();
                });
              })
            : Promise.resolve();
        // A hung synchronous AX call wedges the single-threaded JXA worker -> recycle cleanly
        if (this.#proc === proc && this.#procGen === gen) {
          this.#killImmediate(`timeout:${method}`);
        }
        void waitExit.finally(() => reject(err));
      }, timeoutMs);
      entry.timer = timer;

      this.#pending.set(id, entry);
      this.#syncRefState();

      try {
        // ASCII-escape all non-ASCII UTF-16 code units (including surrogate pairs for emoji)
        // so OS pipe splits can NEVER bisect a multi-byte UTF-8 sequence
        const wireJson = JSON.stringify({ id, method, params }).replace(
          /[\u007f-\uffff]/g,
          (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`
        );
        entry.dispatched = true;
        proc.stdin.write(`${wireJson}\n`);
      } catch (err) {
        this.#pending.delete(id);
        clearTimeout(timer);
        this.#syncRefState();
        reject(err);
      }
    });
  }

  async checkPermissions() {
    return this.request("permissions", {}, { timeoutMs: 1800 });
  }

  async #ensureProcessToken(res) {
    const pid = Number(res?.pid || 0);
    if (!res || !res.alive) {
      if (pid > 0) this.#processStartCache.delete(pid);
      return res;
    }
    if (!res.processToken && process.platform === "darwin" && Number.isInteger(pid) && pid > 0) {
      const now = Date.now();
      let cached = this.#processStartCache.get(pid);
      if (cached && now - cached.at >= 2000) {
        cached = null;
        this.#processStartCache.delete(pid);
      }
      if (!cached) {
        try {
          const { stdout } = await execFileAsync("/bin/ps", ["-p", String(pid), "-o", "lstart="], {
            timeout: 1200,
            env: { ...process.env, LC_ALL: "C" },
          });
          const ms = Date.parse(String(stdout || "").trim());
          if (Number.isFinite(ms)) {
            const ts = Math.floor(ms / 1000);
            cached = { launchTs: ts, processToken: `${pid}:${ts.toFixed(6)}`, at: now };
            if (this.#processStartCache.size >= 256) {
              this.#processStartCache.clear();
            }
            this.#processStartCache.set(pid, cached);
          }
        } catch {}
      }
      if (cached) {
        return {
          ...res,
          launchTs: cached.launchTs,
          processToken: cached.processToken,
        };
      }
    }
    return res;
  }

  async getProcessInfo(pid) {
    const res = await this.request("process_info", { pid }, { timeoutMs: 1000 });
    return this.#ensureProcessToken(res);
  }

  async findRunningApp(appQuery, { requireUnique = false } = {}) {
    const res = await this.request(
      "find_running_app",
      requireUnique ? { appQuery, requireUnique: true } : { appQuery },
      { timeoutMs: 1200 }
    );
    if (res?.ambiguous) return res;
    return this.#ensureProcessToken(res);
  }

  async getFrontmostApp() {
    return this.request("frontmost_app", {}, { timeoutMs: 1000 });
  }

  async restoreFrontmostAppDetailed(pid, opts = {}) {
    const { beforeWriteCheck = null, ...params } = opts || {};
    const res = await this.request(
      "restore_frontmost",
      { pid, ...params },
      { timeoutMs: 1200, beforeWriteCheck }
    );
    return {
      ok: Boolean(res?.ok),
      reason: res?.reason || null,
      definitive: res?.definitive === true,
      fatal: Boolean(res?.fatal),
      code: res?.code || null,
      deliveryState: res?.deliveryState || null,
      securityPrompt: res?.securityPrompt || null,
    };
  }

  async restoreFrontmostApp(pid, opts = {}) {
    const det = await this.restoreFrontmostAppDetailed(pid, opts);
    return det.ok;
  }

  async ensureManualAccessibility(pid) {
    return this.request("ensure_manual_ax", { pid }, { timeoutMs: 1200 });
  }

  async bindSnapshot({ snapshotId, pid, wid = null, windowTitle, elements }) {
    const serialized = [];
    if (elements instanceof Map) {
      for (const [, el] of elements.entries()) {
        serialized.push({
          index: el.index,
          role: el.role || "",
          identifier: el.identifier || null,
          rawText: el.rawText || "",
          help: el.help || null,
          isSecure: Boolean(el.isSecure),
        });
      }
    } else if (Array.isArray(elements)) {
      serialized.push(...elements);
    }
    return this.request(
      "bind_snapshot",
      { snapshotId, pid, wid, windowTitle: windowTitle || "", elements: serialized },
      { timeoutMs: 2200 }
    );
  }

  async verifyLiveRef({ snapshotId, elementIndex = null, expectedPid = null, requireBound = false }) {
    return this.request(
      "verify_live_ref",
      { snapshotId, elementIndex, expectedPid, requireBound },
      { timeoutMs: 1400 }
    );
  }

  async verifyEditableFocus(
    pid,
    { snapshotId = null, elementIndex = null, elementMeta = null, windowTitle = "", wid = null } = {}
  ) {
    return this.request(
      "verify_editable_focus",
      { pid, snapshotId, elementIndex, elementMeta, windowTitle, wid },
      { timeoutMs: 1000 }
    );
  }

  async insertSelectedText(
    pid,
    text,
    { wid = null, expectedBundleId = null, expectedProcessToken = null, beforeWriteCheck = null } = {}
  ) {
    return this.request(
      "insert_selected_text",
      { pid, text, wid, expectedBundleId, expectedProcessToken },
      { timeoutMs: 1800, beforeWriteCheck }
    );
  }

  async scroll(
    pid,
    {
      snapshotId = null,
      elementIndex = null,
      elementMeta = null,
      windowTitle = "",
      wid = null,
      requiredWindowId = null,
      direction = "down",
      pages = 1,
      beforeWriteCheck = null,
    } = {}
  ) {
    return this.request(
      "scroll",
      { pid, snapshotId, elementIndex, elementMeta, windowTitle, wid, requiredWindowId, direction, pages },
      { timeoutMs: 2200, beforeWriteCheck }
    );
  }

  async triggerContextMenu(
    pid,
    {
      snapshotId = null,
      elementIndex = null,
      elementMeta = null,
      windowTitle = "",
      wid = null,
      requiredWindowId = null,
      beforeWriteCheck = null,
    } = {}
  ) {
    return this.request(
      "context_menu",
      { pid, snapshotId, elementIndex, elementMeta, windowTitle, wid, requiredWindowId },
      { timeoutMs: 1800, beforeWriteCheck }
    );
  }

  async postWindowClick(
    pid,
    {
      snapshotId = null,
      elementIndex = null,
      elementMeta = null,
      localPoint = null,
      expectedWindowSize = null,
      x = null,
      y = null,
      frameWidth = 0,
      frameHeight = 0,
      screenCoords = false,
      windowTitle = "",
      wid = null,
      windowBounds = null,
      button = "left",
      clickCount = 1,
      allowAppPostFallback = false,
      requiredWindowId = null,
      expectedProcessToken = null,
      syntheticTag = null,
      beforeWriteCheck = null,
    } = {}
  ) {
    const res = await this.request(
      "window_click",
      {
        pid,
        snapshotId,
        elementIndex,
        elementMeta,
        localPoint,
        expectedWindowSize,
        x,
        y,
        frameWidth,
        frameHeight,
        screenCoords,
        windowTitle,
        wid,
        windowBounds,
        button,
        clickCount,
        allowAppPostFallback,
        requiredWindowId,
        expectedProcessToken,
        syntheticTag: syntheticTag ?? this.#syntheticEventTag,
      },
      { timeoutMs: 2200, beforeWriteCheck }
    );
    return throwIfSentUnknown(res, "PersistentAxBridge partial click delivery");
  }

  async getFocusedWindowInfo(pid, { windowTitle = "" } = {}) {
    if (!Number.isInteger(pid) || pid <= 0 || !this.enabled) return null;
    return this.request("focused_window", { pid, windowTitle }, { timeoutMs: 800 }).catch(() => null);
  }

  async postWindowScroll(
    pid,
    {
      direction = "down",
      pages = 0.7,
      deltaY = null,
      deltaX = null,
      steps = null,
      localPoint = null,
      windowTitle = "",
      wid = null,
      windowBounds = null,
      allowAppPostFallback = false,
      requiredWindowId = null,
      expectedProcessToken = null,
      syntheticTag = null,
      beforeWriteCheck = null,
    } = {}
  ) {
    const res = await this.request(
      "window_scroll",
      {
        pid,
        direction,
        pages,
        deltaY,
        deltaX,
        steps,
        localPoint,
        windowTitle,
        wid,
        windowBounds,
        allowAppPostFallback,
        requiredWindowId,
        expectedProcessToken,
        syntheticTag: syntheticTag ?? this.#syntheticEventTag,
      },
      { timeoutMs: 2200, beforeWriteCheck }
    );
    return throwIfSentUnknown(res, "PersistentAxBridge partial scroll delivery");
  }

  async resolveActionTarget(
    pid,
    {
      snapshotId = null,
      elementIndex = null,
      elementMeta = null,
      localPoint = null,
      windowTitle = "",
      wid = null,
      windowBounds = null,
    } = {}
  ) {
    return this.request(
      "resolve_action_target",
      { pid, snapshotId, elementIndex, elementMeta, localPoint, windowTitle, wid, windowBounds },
      { timeoutMs: 1400 }
    );
  }

  async pressActionTarget(
    pid,
    {
      pressTargetId = null,
      snapshotId = null,
      elementIndex = null,
      elementMeta = null,
      localPoint = null,
      windowTitle = "",
      wid = null,
      windowBounds = null,
      requiredWindowId = null,
      prepBudgetSec = 0.9,
      beforeWriteCheck = null,
    } = {}
  ) {
    const res = await this.request(
      "press_action_target",
      {
        pid,
        pressTargetId,
        snapshotId,
        elementIndex,
        elementMeta,
        localPoint,
        windowTitle,
        wid,
        windowBounds,
        requiredWindowId,
        prepBudgetSec,
      },
      { timeoutMs: 2600, beforeWriteCheck }
    );
    return throwIfSentUnknown(res, "PersistentAxBridge partial press delivery");
  }

  async postWindowKey(
    pid,
    {
      key,
      windowTitle = "",
      wid = null,
      requiredWindowId = null,
      expectedProcessToken = null,
      requiresForegroundFocus = true,
      syntheticTag = null,
      beforeWriteCheck = null,
    } = {}
  ) {
    const res = await this.request(
      "window_key",
      {
        pid,
        key,
        windowTitle,
        wid,
        requiredWindowId,
        expectedProcessToken,
        requiresForegroundFocus,
        syntheticTag: syntheticTag ?? this.#syntheticEventTag,
      },
      { timeoutMs: 2200, beforeWriteCheck }
    );
    return throwIfSentUnknown(res, "PersistentAxBridge partial key delivery");
  }

  async postWindowText(
    pid,
    {
      text,
      windowTitle = "",
      wid = null,
      requiredWindowId = null,
      expectedProcessToken = null,
      requiresForegroundFocus = true,
      syntheticTag = null,
      beforeWriteCheck = null,
    } = {}
  ) {
    const str = String(text ?? "");
    const specialCount = (str.match(/[\r\n\t]/gu) || []).length;
    const dynamicTimeout = Math.max(
      2500,
      Math.min(30_000, 1500 + str.length * 15 + specialCount * 45)
    );
    const res = await this.request(
      "window_text",
      {
        pid,
        text,
        windowTitle,
        wid,
        requiredWindowId,
        expectedProcessToken,
        requiresForegroundFocus,
        syntheticTag: syntheticTag ?? this.#syntheticEventTag,
      },
      { timeoutMs: dynamicTimeout, beforeWriteCheck }
    );
    return throwIfSentUnknown(res, "PersistentAxBridge partial text delivery");
  }

  async probeSecurityPrompts(timeoutMs = 150) {
    return this.request("security_prompt_probe", {}, { timeoutMs });
  }

  async observeWindow({
    pid,
    processToken = null,
    wid = null,
    windowId = null,
    bundleId = null,
    maxNodes = 800,
    maxObservations = 500,
    budgetMs = 450,
  } = {}) {
    const rawWid = wid ?? windowId ?? 0;
    const numWid = typeof rawWid === "boolean" || rawWid === "" ? 0 : Number(rawWid);
    const reqWid =
      Number.isSafeInteger(numWid) && numWid > 0 && numWid <= 4_294_967_295 ? numWid : 0;
    const validPid =
      typeof pid === "number" && Number.isSafeInteger(pid) && pid >= 1 && pid <= 2_147_483_647;
    if (!validPid || !this.enabled) {
      return {
        target: {
          bundleId: null,
          pid: null,
          processToken: null,
          windowId: null,
        },
        title: null,
        source: "native_ax",
        sourceTrusted: false,
        walk_complete: false,
        elements_complete: false,
        observations_truncated: false,
        elements: [],
        incompleteReasons: [this.enabled ? "process_changed" : "untrusted_source"],
      };
    }
    const rpcTimeout = Math.max(800, Math.min(3500, (Number(budgetMs) || 450) + 600));
    return this.request(
      "observe_window",
      {
        pid,
        processToken,
        wid: reqWid > 0 ? reqWid : null,
        bundleId,
        maxNodes,
        maxObservations,
        budgetMs,
      },
      { timeoutMs: rpcTimeout }
    );
  }

  async dropSnapshots({ pid = null, snapshotIds = [] } = {}) {
    if (!this.isRunning) return { ok: true };
    return this.request("drop_snapshots", { pid, snapshotIds }, { timeoutMs: 800 }).catch(() => ({
      ok: false,
    }));
  }

  async invokeMenu(
    pid,
    {
      windowId,
      path,
      expectedProcessToken = null,
      budgetMs = 450,
      beforeWriteCheck = null,
    } = {}
  ) {
    const res = await this.request(
      "invoke_menu",
      {
        pid,
        windowId,
        path,
        expectedProcessToken,
        budgetMs,
      },
      { timeoutMs: 2200, beforeWriteCheck }
    );
    return throwIfSentUnknown(res, "PersistentAxBridge partial invoke_menu delivery");
  }

  async close() {
    this.#closed = true;
    const proc = this.#proc;
    this.#proc = null;
    const err = new Error("PersistentAxBridge closed");
    for (const [, entry] of this.#pending) {
      clearTimeout(entry.timer);
      if (entry.mutating && entry.dispatched) {
        const unkErr = new Error("PersistentAxBridge closed while write in flight");
        unkErr.code = "WRITE_OUTCOME_UNKNOWN";
        unkErr.deliveryState = "sent_unknown";
        unkErr.dispatched = true;
        entry.reject(unkErr);
      } else {
        entry.reject(err);
      }
    }
    this.#pending.clear();

    if (!proc) return;
    proc.__cleanupParentExit?.();
    await new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        resolve();
      };
      proc.once("close", finish);
      const killTimer = setTimeout(() => {
        try {
          proc.kill("SIGKILL");
        } catch {}
        finish();
      }, 180);
      try {
        proc.stdin?.end();
      } catch {
        try {
          proc.kill("SIGTERM");
        } catch {}
      }
    });
  }
}

let sharedAxBridge = null;

export function getSharedAxBridge() {
  if (!sharedAxBridge) {
    sharedAxBridge = new PersistentAxBridge();
  }
  return sharedAxBridge;
}

export async function closeSharedAxBridge() {
  if (!sharedAxBridge) return;
  const instance = sharedAxBridge;
  sharedAxBridge = null;
  await instance.close();
}
