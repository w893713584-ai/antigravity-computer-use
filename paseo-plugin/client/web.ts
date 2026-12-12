import { Platform } from "react-native";
import { isValidScopedLiveViewUrl, parseLiveViewUrl } from "../shared/link-parser";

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
  setUrl(url: string): void;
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

export function isValidLiveViewUrl(raw: string, expectedScope?: string | null): boolean {
  return isValidScopedLiveViewUrl(raw, expectedScope);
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
  if (!isValidScopedLiveViewUrl(url, expectedScope)) {
    callbacks.onError("Invalid or cross-session local Computer Use mini-window URL.");
    return null;
  }

  const parsedInitial = parseLiveViewUrl(url);
  if (!parsedInitial.valid) {
    callbacks.onError("Invalid or cross-session local Computer Use mini-window URL.");
    return null;
  }

  const readyMs = Math.max(10, Number(callbacks.timeoutsMs?.readyMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS));
  const stateMs = Math.max(10, Number(callbacks.timeoutsMs?.stateMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS));
  const frameMs = Math.max(10, Number(callbacks.timeoutsMs?.frameMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS));

  let destroyed = false;
  let mountGeneration = 0;
  let currentUrl = url;
  let currentOrigin = parsedInitial.origin;
  let currentBg = background;
  let iframe: IframeElement | null = null;
  let diagTimer: ReturnType<typeof setTimeout> | null = null;

  let readyReceived = false;
  let stateReceived = false;
  let frameReceived = false;
  let isHidden = false;
  let hasTarget = false;
  let isPaused = false;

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

  const scheduleDiagnosticTimer = (gen: number) => {
    clearDiagTimer();
    if (destroyed || isHidden) return;
    if (!readyReceived) {
      diagTimer = setTimeout(() => {
        diagTimer = null;
        if (!destroyed && gen === mountGeneration && !readyReceived && !isHidden) {
          emitDiagnostic({
            kind: "ready_timeout",
            message: "实时小窗初始化超时（5s 未收到页面就绪信号）。可点击「重试」或检查权限。",
          });
        }
      }, readyMs);
      return;
    }
    if (!stateReceived) {
      diagTimer = setTimeout(() => {
        diagTimer = null;
        if (!destroyed && gen === mountGeneration && !stateReceived && !isHidden) {
          emitDiagnostic({
            kind: "state_timeout",
            message: "小窗鉴权或会话状态同步超时（Token 可能失效或 Broker 忙）。可点击「重试」或检查权限。",
          });
        }
      }, stateMs);
      return;
    }
    if (hasTarget && !isPaused && !frameReceived) {
      diagTimer = setTimeout(() => {
        diagTimer = null;
        if (
          !destroyed &&
          gen === mountGeneration &&
          hasTarget &&
          !isPaused &&
          !isHidden &&
          !frameReceived
        ) {
          emitDiagnostic({
            kind: "frame_timeout",
            message: "暂未收到后台窗口首帧画面。可点击「重试」或检查「录屏与系统录音」权限。",
          });
        }
      }, frameMs);
    }
  };

  const onIframeError = () => {
    if (destroyed) return;
    emitDiagnostic({
      kind: "load_error",
      message: "本地实时小窗加载失败，请点击「重试」或检查权限。",
    });
  };

  const teardownIframe = () => {
    clearDiagTimer();
    if (iframe) {
      iframe.removeEventListener("error", onIframeError);
      iframe.removeAttribute("src");
      iframe.remove();
      iframe = null;
    }
  };

  const createIframe = (nextUrl: string, nextOrigin: string) => {
    teardownIframe();
    mountGeneration += 1;
    const gen = mountGeneration;
    currentUrl = nextUrl;
    currentOrigin = nextOrigin;
    readyReceived = false;
    stateReceived = false;
    frameReceived = false;
    isHidden = false;
    hasTarget = false;
    isPaused = false;
    emitDiagnostic(null);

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
    el.src = nextUrl;
    iframe = el;
    (parent as ParentElement).appendChild(el);
    scheduleDiagnosticTimer(gen);
  };

  const onMessage = (ev: MessageEventLike) => {
    if (destroyed || !iframe) return;
    if (typeof ev.origin !== "string" || ev.origin !== currentOrigin) return;
    if (!iframe.contentWindow || ev.source !== iframe.contentWindow) return;
    const msg = ev.data as Record<string, unknown> | null;
    if (!msg || typeof msg !== "object" || msg.type !== "cua:preview-status") return;

    const gen = mountGeneration;
    const phase = msg.phase;
    if (phase === "ready") {
      readyReceived = true;
      if (typeof msg.hidden === "boolean") {
        isHidden = msg.hidden;
      }
      emitDiagnostic(null);
      scheduleDiagnosticTimer(gen);
      return;
    }
    if (phase === "state") {
      readyReceived = true;
      stateReceived = true;
      if (typeof msg.hidden === "boolean") isHidden = msg.hidden;
      const nextHasTarget = Boolean(msg.hasTarget);
      const nextPaused = Boolean(msg.paused || msg.streamPaused);
      if (!nextHasTarget || msg.streamPaused) {
        frameReceived = false;
      }
      hasTarget = nextHasTarget;
      isPaused = nextPaused;
      if (isHidden || !hasTarget || isPaused || frameReceived) {
        clearDiagTimer();
        emitDiagnostic(null);
      } else {
        emitDiagnostic(null);
        scheduleDiagnosticTimer(gen);
      }
      return;
    }
    if (phase === "frame") {
      readyReceived = true;
      stateReceived = true;
      frameReceived = true;
      clearDiagTimer();
      emitDiagnostic(null);
    }
  };

  window.addEventListener("message", onMessage);
  createIframe(url, parsedInitial.origin);

  return {
    setUrl(next) {
      if (destroyed) return;
      if (!isValidScopedLiveViewUrl(next, expectedScope)) {
        callbacks.onError("Invalid or cross-session local Computer Use mini-window URL.");
        return;
      }
      if (next === currentUrl) return;
      const parsedNext = parseLiveViewUrl(next);
      if (!parsedNext.valid) {
        callbacks.onError("Invalid or cross-session local Computer Use mini-window URL.");
        return;
      }
      createIframe(next, parsedNext.origin);
    },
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
      teardownIframe();
    },
  };
}
