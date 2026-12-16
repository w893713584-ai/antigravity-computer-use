import { Platform } from "react-native";
import { parseScopedLiveViewUrl } from "../shared/link-parser";

// This plugin typechecks without the DOM library. Declare only what this module uses.
interface IframeElement {
  src: string;
  title: string;
  contentWindow?: unknown;
  style: Record<string, string>;
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
  remove(): void;
}
interface ParentElement {
  appendChild(child: unknown): void;
}
interface MessageEventLike {
  origin?: unknown;
  source?: unknown;
  data?: unknown;
}
declare const document: { createElement(tag: "iframe"): IframeElement };
declare const window: {
  addEventListener(type: "message", listener: (ev: MessageEventLike) => void): void;
  removeEventListener(type: "message", listener: (ev: MessageEventLike) => void): void;
};

export interface LivePreviewDiagnostic {
  kind: "ready_timeout" | "state_timeout" | "frame_timeout" | "load_error";
  message: string;
}

export interface LivePreviewHandle {
  setBackground(background: string): void;
  destroy(): void;
}

export interface LivePreviewCallbacks {
  onError(message: string): void;
  onDiagnostic?(diagnostic: LivePreviewDiagnostic | null): void;
  timeoutsMs?: {
    readyMs?: number;
    stateMs?: number;
    frameMs?: number;
  };
}

const DEFAULT_HANDSHAKE_TIMEOUT_MS = 5000;

/** DOM code stays here; native never evaluates it. Mounts a sandboxed local <iframe> into a View. */
export function mountLivePreviewIframe(
  parent: unknown,
  url: string,
  background: string,
  expectedScope: string | null,
  callbacks: LivePreviewCallbacks,
): LivePreviewHandle | null {
  if (Platform.OS !== "web" || !parent) return null;
  const parsed = parseScopedLiveViewUrl(url, expectedScope);
  if (!parsed.valid) {
    callbacks.onError("Invalid or cross-session local Computer Use mini-window URL.");
    return null;
  }

  const readyMs = Math.max(10, Number(callbacks.timeoutsMs?.readyMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS));
  const stateMs = Math.max(10, Number(callbacks.timeoutsMs?.stateMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS));
  const frameMs = Math.max(10, Number(callbacks.timeoutsMs?.frameMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS));

  let destroyed = false;
  let currentBg = background;
  let iframe: IframeElement | null = null;
  let diagTimer: ReturnType<typeof setTimeout> | null = null;

  let readyReceived = false;
  let stateReceived = false;
  let frameReceived = false;
  let isHidden = false;
  let hasTarget = false;
  let isPaused = false;
  let lastTargetGeneration: number | null = null;

  const clearDiagTimer = () => {
    if (diagTimer) {
      clearTimeout(diagTimer);
      diagTimer = null;
    }
  };

  const emitDiagnostic = (diag: LivePreviewDiagnostic | null) => {
    if (!destroyed) {
      callbacks.onDiagnostic?.(diag);
    }
  };

  const scheduleDiagnosticTimer = () => {
    clearDiagTimer();
    if (destroyed || isHidden) return;
    if (!readyReceived) {
      diagTimer = setTimeout(() => {
        diagTimer = null;
        if (!destroyed && !readyReceived && !isHidden) {
          emitDiagnostic({
            kind: "ready_timeout",
            message: "Live mini-window initialization timed out (no ready signal within 5s). Click Retry or check permissions.",
          });
        }
      }, readyMs);
      return;
    }
    if (!stateReceived) {
      diagTimer = setTimeout(() => {
        diagTimer = null;
        if (!destroyed && !stateReceived && !isHidden) {
          emitDiagnostic({
            kind: "state_timeout",
            message: "Mini-window auth or session sync timed out (invalid token or busy broker). Click Retry or check permissions.",
          });
        }
      }, stateMs);
      return;
    }
    if (hasTarget && !isPaused && !frameReceived) {
      diagTimer = setTimeout(() => {
        diagTimer = null;
        if (!destroyed && hasTarget && !isPaused && !isHidden && !frameReceived) {
          emitDiagnostic({
            kind: "frame_timeout",
            message: "No frame received from the background window yet. Click Retry or check Screen Recording permission.",
          });
        }
      }, frameMs);
    }
  };

  const onIframeError = () => {
    if (destroyed) return;
    emitDiagnostic({
      kind: "load_error",
      message: "Failed to load the local live mini-window. Click Retry or check permissions.",
    });
  };

  const onMessage = (ev: MessageEventLike) => {
    if (destroyed || !iframe) return;
    if (typeof ev.origin !== "string" || ev.origin !== parsed.origin) return;
    if (!iframe.contentWindow || ev.source !== iframe.contentWindow) return;
    const msg = ev.data as Record<string, unknown> | null;
    if (!msg || typeof msg !== "object" || msg.type !== "cua:preview-status") return;

    const phase = msg.phase;
    if (phase === "ready") {
      readyReceived = true;
      if (typeof msg.hidden === "boolean") {
        isHidden = msg.hidden;
      }
      emitDiagnostic(null);
      scheduleDiagnosticTimer();
      return;
    }
    if (phase === "state") {
      readyReceived = true;
      stateReceived = true;
      if (typeof msg.hidden === "boolean") isHidden = msg.hidden;
      const nextTargetGen =
        typeof msg.targetGeneration === "number" &&
        Number.isInteger(msg.targetGeneration) &&
        msg.targetGeneration >= 0
          ? msg.targetGeneration
          : null;
      const targetChanged =
        nextTargetGen !== null &&
        lastTargetGeneration !== null &&
        nextTargetGen !== lastTargetGeneration;
      if (nextTargetGen !== null) {
        lastTargetGeneration = nextTargetGen;
      }
      const nextHasTarget = Boolean(msg.hasTarget);
      const nextPaused = Boolean(msg.paused || msg.streamPaused);
      if (!nextHasTarget || msg.streamPaused || targetChanged) {
        frameReceived = false;
      }
      hasTarget = nextHasTarget;
      isPaused = nextPaused;
      if (isHidden || !hasTarget || isPaused || frameReceived) {
        clearDiagTimer();
        emitDiagnostic(null);
      } else {
        emitDiagnostic(null);
        scheduleDiagnosticTimer();
      }
      return;
    }
    if (phase === "frame") {
      const frameTargetGen =
        typeof msg.targetGeneration === "number" &&
        Number.isInteger(msg.targetGeneration) &&
        msg.targetGeneration >= 0
          ? msg.targetGeneration
          : null;
      if (
        frameTargetGen !== null &&
        lastTargetGeneration !== null &&
        frameTargetGen !== lastTargetGeneration
      ) {
        return;
      }
      readyReceived = true;
      stateReceived = true;
      frameReceived = true;
      clearDiagTimer();
      emitDiagnostic(null);
    }
  };

  window.addEventListener("message", onMessage);

  const el = document.createElement("iframe");
  el.title = "Computer Use Live Preview";
  el.setAttribute("sandbox", "allow-scripts allow-same-origin");
  el.setAttribute("referrerpolicy", "no-referrer");
  el.setAttribute("data-testid", "cua-live-iframe");
  Object.assign(el.style, {
    width: "100%",
    height: "100%",
    border: "0",
    display: "block",
    backgroundColor: currentBg,
  });
  el.addEventListener("error", onIframeError);
  el.src = url;
  iframe = el;
  (parent as ParentElement).appendChild(el);
  scheduleDiagnosticTimer();

  return {
    setBackground(nextBackground) {
      currentBg = nextBackground;
      if (iframe) {
        iframe.style.backgroundColor = nextBackground;
      }
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      window.removeEventListener("message", onMessage);
      clearDiagTimer();
      if (iframe) {
        iframe.removeEventListener("error", onIframeError);
        iframe.removeAttribute("src");
        iframe.remove();
        iframe = null;
      }
    },
  };
}
