import { execFile } from "node:child_process";
import crypto from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { promisify } from "node:util";
import {
  BROKER_INFO_PATH,
  BROKER_SOCKET_PATH,
  MAX_LINE_BUFFER_BYTES,
  PROJECT_ROOT,
  SCRIPT_RUNNER_APP_PATH,
  SCRIPT_RUNNER_BIN_PATH,
  SIDECAR_PILL_MARKDOWN,
  canonicalizeRuntimePath,
  computeRuntimeFingerprint,
  detectBrokerHostContext,
  isLocalHttpPreviewHost,
  isMainModule,
  isStrictlyReadOnlyToolCall,
  readPackageVersion,
  resolveSafeSystemTmpDir,
  sanitizePreviewScope,
} from "./constants.mjs";
import { NativeComputerUsePeer } from "./native-peer.mjs";
import {
  bringAppToFrontExplicit,
  captureMainWindowFallbackJpeg,
  dispatchBackgroundPointClickDetailed,
  dispatchBackgroundPointDragDetailed,
  extractResultImage,
  extractResultText,
  findRunningApp,
  getFrontmostAppFast,
  isMiniEmptyDialogSnapshot,
  isProcessAlive,
  launchAppInBackground,
  parseAppsList,
  parseImageDimensions,
  parseSnapshotMetadata,
  promoteMainWindowFocusInBackground,
  redactToolResultSecureText,
  restoreFrontmostAppFast,
  unhideAppWithoutActivating,
} from "./background-policy.mjs";
import {
  SNAPSHOT_REF_DOC,
  SelfActivationTracker,
  SnapshotLedger,
  buildStaleRefToolResult,
  checkMacPermissions,
  computeFrameDigest,
  ensureRendererAccessibility,
  evaluateJxaPostTrust,
  getProcessIdentity,
  matchAdvertisedAction,
  parseQualifiedElementRef,
  resolveRunningAppIdentity,
  sanitizeToolArgsForNative,
  tryHeadlessBackgroundScroll,
  tryHeadlessContextMenu,
  tryHeadlessSelectedTextInsert,
  tryWindowKey,
  tryWindowPostClick,
  tryWindowScroll,
  tryWindowText,
  verifyEditableTextFocus,
} from "./headless-engine.mjs";
import { PersistentAxBridge } from "./ax-bridge.mjs";
import {
  AppSnapshotRegistry,
  isSecureTextRole,
  normalizeWindowObservation,
  resolveFocusedWindowObservation,
} from "./app-snapshot-registry.mjs";
import { buildActionReceipt, extractReusableQueryTerm } from "./action-receipt.mjs";
import { ActionMetricsRegistry } from "./action-metrics.mjs";
import { FocusPolicyGuard } from "./focus-policy-guard.mjs";
import { BackgroundActionExecutor, appendResultFooter, attachDeliveryReceipt } from "./action-executor.mjs";
import { AtomicActExecutor, buildActToolResult } from "./act-executor.mjs";
import { BIND_HOST, recordPreviewAction, SidecarWebAdapter } from "./sidecar-web-adapter.mjs";
import { DesktopHelperClient } from "./desktop-helper-client.mjs";
import { SecurityPromptGuard, hasActiveSecurityPromptChannel } from "./security-prompt-guard.mjs";
import {
  mapToActionPixel,
  mapToWindowPoint,
  normalizeRectPt,
  rectsEqualPt,
  validateFrameRef,
} from "./preview-geometry.mjs";
import { PreviewStreamManager } from "./preview-stream.mjs";
import {
  collectMissingPermissions,
  getPermissionSettingsUrl,
  openMacOsPermissionSettings,
} from "./macos-permissions.mjs";
import { StrictReplSessionManager } from "./repl-runner.mjs";
import {
  TakeoverAbortedError,
  TakeoverController,
  buildUiInteractionPauseClaim,
  isTakeoverAbortedError,
} from "./takeover-controller.mjs";
import { VideoWebSocketHub } from "./video-websocket.mjs";
import { OCR_WINDOW_MCP_TOOL, buildOcrResult, ocrFailure, parseOcrArgs } from "./vision-ocr.mjs";
import {
  VERIFY_STATE_MCP_TOOL,
  buildVerifyInternalError,
  createInvalidArgsError,
  isCanonicalVerifyBundleId,
  validateMcpVerifyStateArgs,
  verifyWindowState,
} from "./state-verifier.mjs";

if (process.platform === "darwin") {
  process.env.TMPDIR = resolveSafeSystemTmpDir(process.env);
}

const execFileAsync = promisify(execFile);
const DEFAULT_FOCUS_SWEEP_DELAYS_MS = [80, 220, 450];
const SIDECAR_TOOL_NOTE = `\nSide-pane live view: include ${SIDECAR_PILL_MARKDOWN} once in your first reply using Computer Use so the user can open the right-hand live mini-window.`;
const T3_SIDECAR_TOOL_NOTE =
  "\nSide-pane live view: include the local HTTP live mini-window link from the first tool result once in your reply.";
const SIDECAR_REF_TOOL_NOTE = `\n${SNAPSHOT_REF_DOC}`;
const LOCKED_SESSION_POSIX_RE = /NSPOSIXErrorDomain\s+Code=2\b/iu;
const LOCKED_SESSION_MESSAGE =
  "macOS 屏幕当前处于锁屏/休眠状态（Locked Use 未启用），请先解锁屏幕后重试，或运行 `open-computer-use locked-use enable` 开启锁屏后台控制。";
const MAX_PREVIEW_SCOPES = 32;
const MAX_SCOPED_FRAME_HISTORY = 8;

function normalizeCoherentIdentity(raw) {
  if (!raw || typeof raw !== "object" || raw.alive === false || raw.ambiguous === true) {
    return null;
  }
  const bundleId = typeof raw.bundleId === "string" ? raw.bundleId.trim() : "";
  const processToken = typeof raw.processToken === "string" ? raw.processToken.trim() : "";
  const pid = Number(raw.pid);
  if (
    !bundleId ||
    bundleId.length > 200 ||
    !processToken ||
    processToken.length > 96 ||
    !Number.isSafeInteger(pid) ||
    pid < 1 ||
    pid > 2_147_483_647
  ) {
    return null;
  }
  return { bundleId, pid, processToken };
}

function raceWithReadOnlyAbort(promise, signal, pauseEpoch = 0) {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(
      signal.reason instanceof TakeoverAbortedError
        ? signal.reason
        : new TakeoverAbortedError("调用已取消（客户端断开或中止）。", {
            code: signal.reason?.code === "PAUSED" ? "PAUSED" : "CANCELLED",
            deliveryState: "not_sent",
            pauseEpoch,
          })
    );
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      reject(
        signal.reason instanceof TakeoverAbortedError
          ? signal.reason
          : new TakeoverAbortedError("调用已取消（客户端断开或中止）。", {
              code: signal.reason?.code === "PAUSED" ? "PAUSED" : "CANCELLED",
              deliveryState: "not_sent",
              pauseEpoch,
            })
      );
    };
    signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve(promise).then(
      (val) => {
        signal.removeEventListener("abort", onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      }
    );
  });
}

export class ComputerUseBrokerServer {
  #actionQueue = Promise.resolve();
  #activeActionCount = 0;
  #screenLockedBackoff = false;
  #ownsBoundSocket = false;
  #boundSocketInode = null;
  #nextConnSeq = 1;
  #closing = false;
  #activeSelectionEpoch = 0;
  #previewScopes = new Map();
  #currentOperationPreviewScope = null;
  #explicitSecurityPromptGuard = false;

  constructor({
    webPort = Number.parseInt(
      process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || process.env.AGY_CUA_WEB_PORT || "0",
      10
    ),
    uiToken = process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || crypto.randomBytes(24).toString("hex"),
    socketPath = BROKER_SOCKET_PATH,
    infoPath = socketPath === BROKER_SOCKET_PATH ? BROKER_INFO_PATH : null,
    actionPeer = null,
    streamPeer = null,
    axBridge = undefined,
    focusController = null,
    promoteMainWindowFn = promoteMainWindowFocusInBackground,
    mainWindowFallbackFn = captureMainWindowFallbackJpeg,
    pointClickFn = dispatchBackgroundPointClickDetailed,
    pointDragFn = dispatchBackgroundPointDragDetailed,
    processIdentityFn = getProcessIdentity,
    runningAppIdentityFn = resolveRunningAppIdentity,
    permissionsFn = checkMacPermissions,
    openPermissionSettingsFn = openMacOsPermissionSettings,
    rendererAccessibilityFn = ensureRendererAccessibility,
    editableFocusFn = verifyEditableTextFocus,
    selectedTextInsertFn = tryHeadlessSelectedTextInsert,
    axScrollFallbackFn = tryHeadlessBackgroundScroll,
    contextMenuFallbackFn = tryHeadlessContextMenu,
    windowClickFn = tryWindowPostClick,
    windowKeyFn = tryWindowKey,
    windowTextFn = tryWindowText,
    windowScrollFn = tryWindowScroll,
    snapshotLedger = null,
    selfActivationTracker = null,
    takeoverController = null,
    securityPromptGuard = null,
    actionMetrics = null,
    desktopHelperClient = undefined,
    launchHelperOnStart = undefined,
    replManager = null,
    scriptRunnerBinPath = null,
    interactDrainTimeoutMs = 4000,
    bringToFrontDrainTimeoutMs = 250,
    maxSseClients = 2,
    reclaimStaleOwner = false,
    runtimeDir = PROJECT_ROOT,
  } = {}) {
    this.uiToken = uiToken;
    this.socketPath = socketPath;
    this.infoPath = infoPath;
    this.brokerBootId = crypto.randomUUID();
    const resolvedRuntimeDir = canonicalizeRuntimePath(runtimeDir || PROJECT_ROOT);
    this.runtimeIdentity = Object.freeze({
      runtimeDir: resolvedRuntimeDir,
      packageVersion: readPackageVersion(resolvedRuntimeDir),
      runtimeFingerprint: computeRuntimeFingerprint(resolvedRuntimeDir),
    });
    this.hostContext = detectBrokerHostContext(process.env);
    this.scriptRunnerBinPath = scriptRunnerBinPath || SCRIPT_RUNNER_BIN_PATH;
    this.interactDrainTimeoutMs = interactDrainTimeoutMs;
    this.bringToFrontDrainTimeoutMs = bringToFrontDrainTimeoutMs;
    this.openPermissionSettingsFn = openPermissionSettingsFn;
    this.replManager = replManager;
    this.reclaimStaleOwner = Boolean(reclaimStaleOwner);
    this.actionMetrics = actionMetrics || new ActionMetricsRegistry();
    this.actionMetrics.bindRuntime?.({
      brokerBootId: this.brokerBootId,
      getStaleRefCount: () => this.state?.headlessStats?.staleRefsBlocked || 0,
    });

    this.takeoverController =
      takeoverController ||
      new TakeoverController({
        onPauseLatched: (info) => this.#onTakeoverPauseLatched(info),
        onPhaseChanged: () => this.#syncTakeoverStateAndBroadcast(),
        onTargetChanged: (target) => {
          this.#syncTrustedAutomationPids(target);
        },
        onResume: async ({ lastTarget }) => {
          if (lastTarget?.bundleId || lastTarget?.app) {
            this.registry.markAppStale(lastTarget.bundleId || lastTarget.app, "resumed_after_takeover");
          }
          this.focusPolicyGuard?.clearHumanTargetTakeover();
          await this.desktopHelperClient?.resetTakeoverLatch().catch(() => {});
          this.webAdapter?.pushActionEvent({
            type: "setting",
            label: "已恢复 AI 操作",
            source: "ui",
            globalBroadcast: true,
          });
        },
        onVerifyUnknownAgentCleared: (agentId) =>
          this.actionPeer?.verifyAndClearStaleUnknownAgent?.(agentId),
      });

    if (!this.replManager) {
      this.replManager = new StrictReplSessionManager({
        broker: this,
        scriptRunnerBinPath: this.scriptRunnerBinPath,
      });
    }

    this.axBridge =
      axBridge !== undefined
        ? axBridge
        : new PersistentAxBridge({
            enabled: !actionPeer && process.platform === "darwin",
            syntheticEventTag: this.takeoverController.syntheticEventTag,
          });
    if (typeof this.axBridge?.setSyntheticEventTag === "function") {
      this.axBridge.setSyntheticEventTag(this.takeoverController.syntheticEventTag);
    }

    let lastActionPeerInstanceId = null;
    this.actionPeer =
      actionPeer ||
      new NativeComputerUsePeer({
        name: "action-engine",
        envOverrides:
          socketPath === BROKER_SOCKET_PATH
            ? { OPEN_COMPUTER_USE_AGENT_SOCKET_NAMESPACE: "agy-action" }
            : {},
        ownsSocketNamespace: socketPath === BROKER_SOCKET_PATH ? true : undefined,
        onMutatingTimeoutUnknown: (agentId) => {
          this.takeoverController.markWriteOutcomeUnknown(agentId);
        },
        onAgentInstanceCleared: (agentId) => {
          this.takeoverController.clearWriteOutcomeUnknown(agentId);
          this.registry?.invalidateActionScreenshots?.(agentId);
        },
        onChildSpawned: () => {
          const curId = this.actionPeer?.agentInstanceId || null;
          if (lastActionPeerInstanceId && curId && curId !== lastActionPeerInstanceId) {
            this.registry?.invalidateActionScreenshots?.(lastActionPeerInstanceId);
          }
          if (curId) lastActionPeerInstanceId = curId;
          this.#syncTrustedAutomationPids();
        },
      });
    this.streamPeer =
      streamPeer ||
      new NativeComputerUsePeer({
        name: "stream-engine",
        envOverrides:
          socketPath === BROKER_SOCKET_PATH
            ? { OPEN_COMPUTER_USE_AGENT_SOCKET_NAMESPACE: "agy-stream" }
            : {},
        ownsSocketNamespace: socketPath === BROKER_SOCKET_PATH ? true : undefined,
        onChildSpawned: () => {
          this.#syncTrustedAutomationPids();
        },
      });

    const shouldLaunchHelper =
      typeof launchHelperOnStart === "boolean"
        ? launchHelperOnStart
        : socketPath === BROKER_SOCKET_PATH &&
          !actionPeer &&
          process.platform === "darwin" &&
          process.env.AGY_CUA_DISABLE_HELPER_AUTOSTART !== "1";
    this.launchHelperOnStart = shouldLaunchHelper;

    this.wsHub = new VideoWebSocketHub({
      brokerBootId: this.brokerBootId,
      getPort: () => this.webAdapter?.webPort || 0,
      onSubscriberConnected: (sub) => this.previewStreamManager?.onWsSubscriberConnected(sub),
      onSubscriberClosed: (sub, reason) => this.previewStreamManager?.onWsSubscriberClosed(sub, reason),
      onSubscriberNeedIdr: (sub) => this.previewStreamManager?.onWsSubscriberNeedIdr(sub),
    });

    this.securityPromptGuard =
      securityPromptGuard ||
      new SecurityPromptGuard({
        probeHelper: (timeoutMs) => this.desktopHelperClient?.probeSecurityPrompts?.(timeoutMs),
        probeJxa: (timeoutMs) => this.axBridge?.probeSecurityPrompts?.(timeoutMs),
        onProtectedState: (state) => {
          this.#onSecurityPromptProtectedPush(state);
        },
      });
    this.#explicitSecurityPromptGuard = Boolean(securityPromptGuard);

    this.desktopHelperClient =
      desktopHelperClient !== undefined
        ? desktopHelperClient
        : shouldLaunchHelper
          ? new DesktopHelperClient({
              brokerBootId: this.brokerBootId,
              syntheticEventTag: this.takeoverController.syntheticEventTag,
              onSensorEvent: (evt) => {
                this.focusPolicyGuard?.noteSensorEvent(evt);
                return this.takeoverController.handleSensorEvent(evt);
              },
              onCapabilitiesChanged: (caps) => {
                this.takeoverController.setHelperCapabilities(caps);
                this.securityPromptGuard?.updateHelperConnection({
                  connected: Boolean(this.desktopHelperClient?.available),
                  generation: Number(this.desktopHelperClient?.connectionGeneration || 0),
                  capabilities: caps,
                });
                this.previewStreamManager?.bumpCapabilityEpoch();
                this.#syncTakeoverStateFields();
                void this.#refreshPermissionsQuietly()
                  .then(() => {
                    this.#syncPreviewStateFields();
                    this.webAdapter?.broadcastState();
                  })
                  .catch(() => {});
              },
              onSecurityPromptState: (state, gen) => {
                this.securityPromptGuard?.onHelperPushState(state, gen);
              },
              onStatusChanged: (diag) => {
                this.securityPromptGuard?.updateHelperConnection({
                  connected: Boolean(diag?.available ?? this.desktopHelperClient?.available),
                  generation: Number(
                    diag?.connectionGeneration ?? this.desktopHelperClient?.connectionGeneration ?? 0
                  ),
                  capabilities: diag?.capabilities || null,
                });
                this.#syncTakeoverStateFields();
                void this.#refreshPermissionsQuietly()
                  .then(() => {
                    this.#syncPreviewStateFields();
                    this.webAdapter?.broadcastState();
                  })
                  .catch(() => {});
              },
              onVideoPacket: (pkt) => this.previewStreamManager?.handleVideoPacket(pkt),
              onStreamStatus: (st) => void this.previewStreamManager?.handleHelperStreamStatus(st),
            })
          : null;

    if (desktopHelperClient !== undefined && desktopHelperClient) {
      const origOnSensorEvent =
        typeof desktopHelperClient.onSensorEvent === "function"
          ? desktopHelperClient.onSensorEvent.bind(desktopHelperClient)
          : null;
      const origOnCapabilitiesChanged =
        typeof desktopHelperClient.onCapabilitiesChanged === "function"
          ? desktopHelperClient.onCapabilitiesChanged.bind(desktopHelperClient)
          : null;
      const origOnSecurityPromptState =
        typeof desktopHelperClient.onSecurityPromptState === "function"
          ? desktopHelperClient.onSecurityPromptState.bind(desktopHelperClient)
          : null;
      desktopHelperClient.onSensorEvent = (evt) => {
        this.focusPolicyGuard?.noteSensorEvent(evt);
        if (origOnSensorEvent) return origOnSensorEvent(evt);
        return this.takeoverController.handleSensorEvent(evt);
      };
      desktopHelperClient.onCapabilitiesChanged = (caps) => {
        this.securityPromptGuard?.updateHelperConnection({
          connected: Boolean(desktopHelperClient.available),
          generation: Number(desktopHelperClient.connectionGeneration || 0),
          capabilities: caps,
        });
        if (origOnCapabilitiesChanged) return origOnCapabilitiesChanged(caps);
      };
      desktopHelperClient.onSecurityPromptState = (state, gen) => {
        this.securityPromptGuard?.onHelperPushState(state, gen);
        if (origOnSecurityPromptState) return origOnSecurityPromptState(state, gen);
      };
      desktopHelperClient.onVideoPacket = (pkt) => this.previewStreamManager?.handleVideoPacket(pkt);
      desktopHelperClient.onStreamStatus = (st) =>
        void this.previewStreamManager?.handleHelperStreamStatus(st);
      const initDiag = desktopHelperClient.getDiagnostics?.();
      this.securityPromptGuard.updateHelperConnection({
        connected: Boolean(initDiag?.available ?? desktopHelperClient.available),
        generation: Number(initDiag?.connectionGeneration ?? desktopHelperClient.connectionGeneration ?? 0),
        capabilities: initDiag?.capabilities || null,
      });
    }

    this.previewStreamManager = new PreviewStreamManager({
      brokerBootId: this.brokerBootId,
      desktopHelperClient: this.desktopHelperClient,
      wsHub: this.wsHub,
      onStateChanged: () => {
        this.#syncPreviewStateFields();
        for (const rec of this.#previewScopes.values()) {
          if (rec.targetKey) {
            this.#syncPreviewStateFieldsForScope(rec);
          }
        }
        this.webAdapter?.broadcastState();
      },
      onFallbackJpegFrame: async (jpeg) => {
        if (!jpeg?.data) return;
        const imgItem = { type: "image", mimeType: jpeg.mimeType || "image/jpeg", data: jpeg.data };
        const frameMeta = {
          targetKey: jpeg.targetKey,
          geometryRev: jpeg.geometryRev,
          windowId: jpeg.windowId,
        };
        if (this.state.activeApp && (!this.state.targetKey || this.state.targetKey === jpeg.targetKey)) {
          this.webAdapter?.updateFrameFromImageItem(imgItem, 0, { frameMeta });
          this.#syncPreviewStateFields();
          this.webAdapter?.broadcastState(null);
        }
        for (const [scopeId, rec] of this.#previewScopes.entries()) {
          if (rec.activeApp && rec.targetKey && rec.targetKey === jpeg.targetKey) {
            this.#updateScopeFrame(rec, imgItem, 0, { frameMeta });
            this.#syncPreviewStateFieldsForScope(rec);
            this.webAdapter?.broadcastState(scopeId);
          }
        }
      },
      onRequestJpegTick: () => {
        this.webAdapter?.ensureStreamLoop();
        void this.#captureStreamFrameOnce();
      },
    });

    this.promoteMainWindowFn = promoteMainWindowFn;
    this.mainWindowFallbackFn = mainWindowFallbackFn;
    this.runningAppIdentityFn = runningAppIdentityFn;
    this.permissionsFn = permissionsFn;
    this.axScrollFallbackFn = axScrollFallbackFn;
    this.windowClickFn = windowClickFn;
    this.windowScrollFn = windowScrollFn;

    this.socketServer = null;
    this.socketClients = new Set();
    this.streamInFlight = false;
    this.cachedTools = null;

    const tkState = this.takeoverController.publicState();
    // Live UI state shared with the Aux Pane mini-window
    this.state = {
      activeApp: null,
      appDisplayName: null,
      bundleId: null,
      pid: null,
      windowId: null,
      pinnedWindowId: null,
      targetKey: null,
      geometryRev: 1,
      availableWindows: [],
      previewGeometry: null,
      previewReadOnly: false,
      previewReadOnlyReason: null,
      streamPaused: false,
      streamPausedReason: null,
      videoTransport: "jpeg",
      windowTitle: null,
      occludedNote: false,
      activeSnapshotId: null,
      followAi: true,
      paused: tkState.paused,
      pausePhase: tkState.pausePhase,
      pauseEpoch: tkState.pauseEpoch,
      pauseReason: tkState.pauseReason,
      pauseDetail: tkState.pauseDetail,
      takeoverMode: tkState.takeoverMode,
      emergencyHotkey: tkState.emergencyHotkey,
      aiStatus: "idle",
      lastAction: null,
      actionSeq: 0,
      frameSeq: 0,
      frameWidth: 0,
      frameHeight: 0,
      frameLatencyMs: 0,
      lastActivityAt: 0,
      recentActions: [],
      runningApps: [],
      permissions: {
        platform: process.platform,
        accessibility: null,
        screenRecording: null,
      },
      permissionComponents: null,
      headlessStats: {
        snapshotsIssued: 0,
        staleRefsBlocked: 0,
        focusStealsPrevented: 0,
        verifiedMutations: 0,
        totalMutations: 0,
      },
    };
    this.#ocuObservationStats = {
      actionOk: null,
      streamOk: null,
      lastError: null,
      checkedAt: null,
    };

    // Deep Module 1: AppSnapshotRegistry
    this.registry = new AppSnapshotRegistry({
      snapshotLedger: snapshotLedger || new SnapshotLedger(),
      axBridge: this.axBridge,
      processIdentityFn,
      rendererAccessibilityFn,
      onSnapshotIssued: () => {
        this.state.headlessStats.snapshotsIssued += 1;
      },
      onHotTargetChecked: (available) => {
        this.actionMetrics.recordHotTarget(available);
      },
    });
    this.snapshotLedger = this.registry.ledger;
    this.appMetaCache = this.registry.cache;

    // Deep Module 2: FocusPolicyGuard
    this.focusController = {
      getFrontmostApp: () => getFrontmostAppFast({ axBridge: this.axBridge }),
      restoreFrontmostApp: (pid, opts = {}) =>
        restoreFrontmostAppFast(pid, { axBridge: this.axBridge, ...(opts || {}) }),
      sweepDelaysMs: DEFAULT_FOCUS_SWEEP_DELAYS_MS,
      ...(focusController || {}),
    };
    this.focusPolicyGuard = new FocusPolicyGuard({
      focusController: this.focusController,
      tracker: selfActivationTracker || new SelfActivationTracker(),
      resolveTargetInfo: (app) => this.#buildTargetFocusInfo(app),
      syntheticEventTag: this.takeoverController.syntheticEventTag,
      onFocusStealPrevented: ({ app, targetApp, routeKey }) => {
        this.state.headlessStats.focusStealsPrevented += 1;
        this.#pushScopedActionEvent(
          this.#currentOperationPreviewScope,
          {
            type: "focus_guard",
            label: `拦截焦点抢占 · 已拉回后台${routeKey ? ` (${routeKey})` : ""}`,
            source: "ai",
            app,
            targetApp,
          },
          { mirrorToGlobal: true }
        );
      },
    });
    this.selfActivationTracker = this.focusPolicyGuard.tracker;

    // Deep Module 3: BackgroundActionExecutor + AtomicActExecutor
    this.actionExecutor = new BackgroundActionExecutor({
      actionPeer: this.actionPeer,
      axBridge: this.axBridge,
      desktopHelperClient: this.desktopHelperClient,
      focusPolicyGuard: this.focusPolicyGuard,
      registry: this.registry,
      unhideAppFn: unhideAppWithoutActivating,
      refreshActionStateFn: (app, { shouldFollow, operation = null } = {}) =>
        this.#safeGetAppState(
          this.actionPeer,
          { app, include_ax: true, include_screenshot: true, max_tree_nodes: 150 },
          {
            updateActiveApp: shouldFollow,
            allowLaunch: false,
            operation,
            previewScope: this.#currentOperationPreviewScope,
          }
        ),
      pointClickFn,
      pointDragFn,
      editableFocusFn,
      selectedTextInsertFn,
      axScrollFallbackFn,
      contextMenuFallbackFn,
      windowClickFn,
      windowKeyFn,
      windowTextFn,
      windowScrollFn,
      takeoverController: this.takeoverController,
      securityPromptGuard: this.securityPromptGuard,
      explicitSecurityPromptGuard: this.#explicitSecurityPromptGuard,
      actionMetrics: this.actionMetrics,
      hasLiveStreamForTarget: (target) =>
        Boolean(this.previewStreamManager?.hasLiveStreamForTarget?.(target)),
    });

    this.actExecutor = new AtomicActExecutor({
      getActionPeer: () => this.actionPeer,
      getAxBridge: () => this.axBridge,
      registry: this.registry,
      actionExecutor: this.actionExecutor,
      takeoverController: this.takeoverController,
      actionMetrics: this.actionMetrics,
      hasLiveStreamForTarget: (target) =>
        Boolean(this.previewStreamManager?.hasLiveStreamForTarget?.(target)),
      getRunningAppIdentityFn: () => this.runningAppIdentityFn,
      isBrokerPaused: () => this.state.paused,
      checkAppRunning: (peer, appQuery) => this.#checkAppRunning(peer, appQuery),
      readWindowObservation: (target, opts) => this.#readWindowObservation(target, opts),
      safeGetAppState: (peer, args, opts) =>
        this.#safeGetAppState(peer, args, {
          previewScope: this.#currentOperationPreviewScope,
          ...(opts || {}),
        }),
      processQueryResult: (app, res, opts) =>
        this.#processQueryResult(app, res, {
          previewScope: this.#currentOperationPreviewScope,
          ...(opts || {}),
        }),
      registerOperationTarget: (op, app, meta, explicitWid) =>
        this.#registerOperationTarget(op, app, meta, explicitWid),
      isSameActiveApp: (appQuery) => this.#isSameActiveApp(appQuery),
      onAdoptFollowTarget: ({ activeApp, bundleId, pid, appDisplayName, windowTitle }) => {
        this.state.activeApp = activeApp;
        this.state.bundleId = bundleId;
        this.state.pid = pid;
        this.state.appDisplayName = appDisplayName;
        this.state.windowTitle = windowTitle;
        if (this.#currentOperationPreviewScope) {
          const scopeRec = this.#getOrCreatePreviewScope(this.#currentOperationPreviewScope);
          if (scopeRec && (scopeRec.followAi || !scopeRec.activeApp)) {
            scopeRec.activeApp = activeApp;
            scopeRec.bundleId = bundleId;
            scopeRec.pid = pid;
            scopeRec.appDisplayName = appDisplayName;
            scopeRec.windowTitle = windowTitle;
            scopeRec.updatedAt = Date.now();
          }
        }
      },
      onMutationRecorded: (evt) => {
        this.state.headlessStats.totalMutations += 1;
        this.#pushScopedActionEvent(this.#currentOperationPreviewScope, evt, {
          mirrorToGlobal: true,
        });
      },
      onVerifiedMutationRecorded: () => {
        this.state.headlessStats.verifiedMutations += 1;
      },
    });

    // Deep Module 4: SidecarWebAdapter
    this.webAdapter = new SidecarWebAdapter({
      webPort,
      uiToken,
      brokerBootId: this.brokerBootId,
      state: this.state,
      getScopedState: (scopeId) => this.#publicStateForScope(scopeId),
      getScopedFrame: (scopeId) => this.#getScopedFrameStore(scopeId),
      hasAnyActivePreviewApp: () => this.#hasAnyActivePreviewApp(),
      getLastActivityAt: () => this.#getMaxLastActivityAt(),
      getActiveActionCount: () => this.#activeActionCount,
      shouldPollJpeg: () => this.#shouldPollAnyJpeg(),
      isScreenLockedBackoff: () => this.#screenLockedBackoff,
      refreshPermissionsQuietly: () => this.#refreshPermissionsQuietly(),
      getPermissionsReport: () => this.getPermissionsReport(),
      onRequestPermission: (kind, opts) => this.#handleRequestPermission(kind, opts),
      onOpenPermissionSettings: (kind) => this.#handleOpenPermissionSettings(kind),
      refreshAppsList: () => this.refreshAppsList(),
      onGetWindows: (opts) => this.#handleGetWindows(opts),
      runSerializedAction: (fn) => this.#runSerializedAction(fn),
      onSelectApp: (target, data) => this.#handleSelectApp(target, data),
      onBringToFront: (target, opts) => this.#handleBringToFront(target, opts),
      preQueueValidateInteract: (app, data) => this.#preQueueValidateInteract(app, data),
      onInteract: (app, data) => this.#handleInteract(app, data),
      onTakeoverClaim: (data) => this.#handleTakeoverClaim(data),
      onSettingsUpdate: (data) => this.#handleSettingsUpdate(data),
      onVideoSubscribe: (data) => this.#handleVideoSubscribe(data),
      onVideoControl: (data) => this.#handleVideoControl(data),
      wsHub: this.wsHub,
      captureStreamTick: () => this.#captureStreamFrameOnce(),
      getHeadlessStats: () => this.#getPublicHeadlessStats(),
      maxSseClients,
    });
  }

  #createEmptyScopeRecord(scopeId) {
    return {
      scopeId,
      activeApp: null,
      appDisplayName: null,
      bundleId: null,
      pid: null,
      windowId: null,
      pinnedWindowId: null,
      targetKey: null,
      geometryRev: 1,
      availableWindows: [],
      previewGeometry: null,
      previewReadOnly: false,
      previewReadOnlyReason: null,
      streamPaused: false,
      streamPausedReason: null,
      videoTransport: "jpeg",
      windowTitle: null,
      occludedNote: false,
      activeSnapshotId: null,
      followAi: true,
      aiStatus: "idle",
      lastAction: null,
      actionSeq: 0,
      frameSeq: 0,
      frameWidth: 0,
      frameHeight: 0,
      frameLatencyMs: 0,
      lastActivityAt: 0,
      recentActions: [],
      latestFrameBytes: null,
      latestFrameMime: "image/jpeg",
      frameHistory: [],
      activeSelectionEpoch: 0,
      updatedAt: Date.now(),
    };
  }

  #getPreviewScope(scopeId) {
    const clean = sanitizePreviewScope(scopeId || "");
    if (!clean) return null;
    const rec = this.#previewScopes.get(clean) || null;
    if (rec) rec.updatedAt = Date.now();
    return rec;
  }

  #getOrCreatePreviewScope(scopeId) {
    const clean = sanitizePreviewScope(scopeId || "");
    if (!clean) return null;
    let rec = this.#previewScopes.get(clean);
    if (rec) {
      rec.updatedAt = Date.now();
      return rec;
    }
    rec = this.#createEmptyScopeRecord(clean);
    this.#previewScopes.set(clean, rec);
    if (this.#previewScopes.size > MAX_PREVIEW_SCOPES) {
      let evictKey = null;
      let oldestTs = Infinity;
      for (const [k, v] of this.#previewScopes.entries()) {
        if (k === clean) continue;
        if (this.webAdapter?.hasSseClientsForScope?.(k)) continue;
        if (v.updatedAt < oldestTs) {
          oldestTs = v.updatedAt;
          evictKey = k;
        }
      }
      if (evictKey) {
        this.#previewScopes.delete(evictKey);
      }
    }
    return rec;
  }

  #isSameAppInScope(appQuery, scopeRec) {
    if (!scopeRec) return this.#isSameActiveApp(appQuery);
    return this.registry.isSameApp(appQuery, scopeRec);
  }

  #getScopedFrameStore(scopeId) {
    const rec = this.#getPreviewScope(scopeId);
    if (!rec) {
      return { frameHistory: [], latestFrameBytes: null, latestFrameMime: "image/jpeg" };
    }
    return {
      frameHistory: rec.frameHistory,
      latestFrameBytes: rec.latestFrameBytes,
      latestFrameMime: rec.latestFrameMime,
    };
  }

  #getPublicHeadlessStats() {
    return {
      ...this.state.headlessStats,
      actionMetricsV1: this.actionMetrics.snapshot(),
    };
  }

  #publicStateForScope(scopeId) {
    const clean = sanitizePreviewScope(scopeId || "");
    if (!clean) return this.webAdapter.publicState(null);
    const rec = this.#previewScopes.get(clean) || this.#createEmptyScopeRecord(clean);
    return {
      brokerBootId: this.brokerBootId,
      scopeId: clean,
      activeApp: rec.activeApp,
      appDisplayName: rec.appDisplayName,
      bundleId: rec.bundleId,
      pid: rec.pid,
      windowId: rec.windowId ?? null,
      pinnedWindowId: rec.pinnedWindowId ?? null,
      targetKey: rec.targetKey ?? null,
      geometryRev: rec.geometryRev ?? 1,
      windowTitle: rec.windowTitle,
      occludedNote: rec.occludedNote,
      activeSnapshotId: rec.activeSnapshotId,
      followAi: rec.followAi,
      paused: this.state.paused,
      pausePhase: this.state.pausePhase || (this.state.paused ? "paused" : "running"),
      pauseEpoch: this.state.pauseEpoch ?? 0,
      pauseReason: this.state.pauseReason || null,
      pauseDetail: this.state.pauseDetail || null,
      takeoverMode: this.state.takeoverMode || "baseline",
      emergencyHotkey: this.state.emergencyHotkey || "ctrl+opt+escape",
      aiStatus: rec.aiStatus,
      lastAction: rec.lastAction,
      actionSeq: rec.actionSeq,
      frameSeq: rec.frameSeq,
      frameWidth: rec.frameWidth,
      frameHeight: rec.frameHeight,
      frameLatencyMs: rec.frameLatencyMs,
      hasFrame: Boolean(rec.latestFrameBytes),
      previewGeometry: rec.previewGeometry ?? null,
      previewReadOnly: Boolean(rec.previewReadOnly),
      previewReadOnlyReason: rec.previewReadOnlyReason ?? null,
      streamPaused: Boolean(rec.streamPaused),
      streamPausedReason: rec.streamPausedReason ?? null,
      videoTransport: rec.videoTransport || "jpeg",
      availableWindows: Array.isArray(rec.availableWindows) ? rec.availableWindows : [],
      recentActions: rec.recentActions,
      runningApps: this.state.runningApps,
      permissions: this.state.permissions,
      ...(this.state.permissionComponents
        ? { permissionComponents: this.state.permissionComponents }
        : {}),
      headlessStats: this.#getPublicHeadlessStats(),
    };
  }

  #hasAnyActivePreviewApp() {
    if (this.state.activeApp) return true;
    const scopes = this.webAdapter?.getActiveSseScopes?.() || new Set();
    for (const s of scopes) {
      if (!s) continue;
      const rec = this.#previewScopes.get(s);
      if (rec?.activeApp) return true;
    }
    return false;
  }

  #shouldPollAnyJpeg() {
    const scopes = this.webAdapter?.getActiveSseScopes?.();
    if (!scopes || scopes.size === 0) {
      return this.state.targetKey
        ? this.previewStreamManager.needsJpegPolling(this.state.targetKey)
        : Boolean(this.state.activeApp && !this.state.pinnedWindowId);
    }
    for (const s of scopes) {
      if (!s) {
        const needsDefault = this.state.targetKey
          ? this.previewStreamManager.needsJpegPolling(this.state.targetKey)
          : Boolean(this.state.activeApp && !this.state.pinnedWindowId);
        if (needsDefault) return true;
      } else {
        const rec = this.#previewScopes.get(s);
        if (!rec?.activeApp) continue;
        const needsScoped = rec.targetKey
          ? this.previewStreamManager.needsJpegPolling(rec.targetKey)
          : Boolean(rec.activeApp && !rec.pinnedWindowId);
        if (needsScoped) return true;
      }
    }
    return false;
  }

  #getMaxLastActivityAt() {
    let maxTs = Number(this.state.lastActivityAt || 0);
    for (const rec of this.#previewScopes.values()) {
      if (rec.lastActivityAt > maxTs) maxTs = rec.lastActivityAt;
    }
    return maxTs;
  }

  #syncPreviewStateFieldsForScope(scopeRec, geom = null, availableWindows = null) {
    if (!scopeRec) return;
    const resolvedGeom =
      geom || (scopeRec.targetKey ? this.previewStreamManager.getGeometry(scopeRec.targetKey) : null);
    const vs = this.previewStreamManager.getViewTransportSummary(
      resolvedGeom?.targetKey || scopeRec.targetKey
    );
    scopeRec.targetKey = resolvedGeom?.targetKey || null;
    scopeRec.geometryRev = resolvedGeom?.geometryRev || 1;
    scopeRec.windowId =
      resolvedGeom?.windowId > 0
        ? resolvedGeom.windowId
        : scopeRec.pinnedWindowId || scopeRec.windowId || null;
    if (Array.isArray(availableWindows)) {
      scopeRec.availableWindows = availableWindows;
    }
    scopeRec.previewGeometry = resolvedGeom
      ? {
          brokerBootId: resolvedGeom.brokerBootId,
          targetKey: resolvedGeom.targetKey,
          pid: resolvedGeom.pid,
          windowId: resolvedGeom.windowId,
          explicitWindowId: resolvedGeom.explicitWindowId,
          geometryRev: resolvedGeom.geometryRev,
          windowBoundsPt: resolvedGeom.windowBoundsPt,
          previewContentRectPt: resolvedGeom.previewContentRectPt,
          previewPixelSize: resolvedGeom.previewPixelSize,
          actionContentRectPt: resolvedGeom.actionContentRectPt,
          actionPixelSize: resolvedGeom.actionPixelSize,
          scaleFactor: resolvedGeom.scaleFactor,
          readOnly: resolvedGeom.readOnly,
          readOnlyReason: resolvedGeom.readOnlyReason,
          deliveryRoute: resolvedGeom.deliveryRoute,
        }
      : null;
    scopeRec.previewReadOnly = Boolean(resolvedGeom?.readOnly);
    scopeRec.previewReadOnlyReason = resolvedGeom?.readOnlyReason || null;
    scopeRec.streamPaused = Boolean(vs.streamPaused);
    scopeRec.streamPausedReason = vs.streamPaused ? vs.reason || "stream_paused" : null;
    scopeRec.videoTransport = vs.transport || "jpeg";
    scopeRec.updatedAt = Date.now();
  }

  #updateScopeFrame(scopeRec, imageItem, latencyMs = 0, { frameMeta = null } = {}) {
    if (!scopeRec || !imageItem?.data) return null;
    const bytes = Buffer.from(imageItem.data, "base64");
    const dims = parseImageDimensions(bytes);
    const nextTargetKey = frameMeta?.targetKey ?? scopeRec.targetKey ?? null;
    const nextGeomRev = frameMeta?.geometryRev ?? scopeRec.geometryRev ?? 1;
    const nextWindowId = frameMeta
      ? (frameMeta.windowId ?? null)
      : (scopeRec.pinnedWindowId > 0 ? null : (scopeRec.windowId ?? null));
    const nextAmbiguous = Boolean(frameMeta?.ambiguous);
    const lastHist = scopeRec.frameHistory[scopeRec.frameHistory.length - 1] || null;
    const identityChanged =
      !lastHist ||
      lastHist.targetKey !== nextTargetKey ||
      lastHist.geometryRev !== nextGeomRev ||
      (lastHist.windowId ?? null) !== (nextWindowId ?? null) ||
      Boolean(lastHist.ambiguous) !== nextAmbiguous;
    const unchanged =
      !identityChanged &&
      scopeRec.latestFrameBytes &&
      scopeRec.latestFrameBytes.length === bytes.length &&
      Buffer.compare(scopeRec.latestFrameBytes, bytes) === 0;

    scopeRec.latestFrameBytes = bytes;
    scopeRec.latestFrameMime = imageItem.mimeType || "image/jpeg";
    if (dims) {
      scopeRec.frameWidth = dims.width;
      scopeRec.frameHeight = dims.height;
    }
    if (latencyMs > 0) {
      scopeRec.frameLatencyMs = latencyMs;
    }
    scopeRec.updatedAt = Date.now();
    if (!unchanged) {
      scopeRec.frameSeq += 1;
      const frameRef = {
        transport: "jpeg",
        brokerBootId: this.brokerBootId,
        seq: scopeRec.frameSeq,
        targetKey: nextTargetKey,
        geometryRev: nextGeomRev,
        windowId: nextWindowId,
      };
      scopeRec.frameHistory.push({
        seq: scopeRec.frameSeq,
        bytes,
        mimeType: scopeRec.latestFrameMime,
        width: scopeRec.frameWidth,
        height: scopeRec.frameHeight,
        targetKey: nextTargetKey,
        geometryRev: nextGeomRev,
        windowId: nextWindowId,
        ambiguous: nextAmbiguous,
        frameRef,
      });
      if (scopeRec.frameHistory.length > MAX_SCOPED_FRAME_HISTORY) {
        scopeRec.frameHistory.splice(0, scopeRec.frameHistory.length - MAX_SCOPED_FRAME_HISTORY);
      }
      this.webAdapter.broadcastSse(
        "frame",
        {
          brokerBootId: this.brokerBootId,
          scopeId: scopeRec.scopeId,
          frameSeq: scopeRec.frameSeq,
          targetKey: nextTargetKey,
          geometryRev: nextGeomRev,
          windowId: nextWindowId,
          frameRef,
          width: scopeRec.frameWidth,
          height: scopeRec.frameHeight,
          latencyMs: scopeRec.frameLatencyMs,
        },
        { scopeId: scopeRec.scopeId }
      );
    }
    return dims;
  }

  #pushScopedActionEvent(scopeId, evtData, { mirrorToGlobal = false } = {}) {
    const clean = sanitizePreviewScope(scopeId || "");
    if (clean) {
      const rec = this.#getOrCreatePreviewScope(clean);
      rec.actionSeq += 1;
      rec.lastActivityAt = Date.now();
      rec.updatedAt = rec.lastActivityAt;
      const evt = recordPreviewAction(rec, {
        seq: rec.actionSeq,
        type: evtData.type,
        label: evtData.label,
        source: evtData.source || "ai",
        app: evtData.app || rec.appDisplayName || rec.activeApp,
        targetApp: evtData.targetApp || rec.bundleId || rec.activeApp,
        normX: Number.isFinite(evtData.normX) ? Math.max(0, Math.min(1, evtData.normX)) : null,
        normY: Number.isFinite(evtData.normY) ? Math.max(0, Math.min(1, evtData.normY)) : null,
        ...(evtData.windowPointPt &&
        Number.isFinite(Number(evtData.windowPointPt.x)) &&
        Number.isFinite(Number(evtData.windowPointPt.y))
          ? {
              windowPointPt: {
                x: Number(evtData.windowPointPt.x),
                y: Number(evtData.windowPointPt.y),
              },
            }
          : {}),
        ...(Number(evtData.windowId) > 0 ? { windowId: Number(evtData.windowId) } : {}),
        ...(rec.targetKey ? { targetKey: rec.targetKey } : {}),
        timestamp: rec.lastActivityAt,
      });
      this.webAdapter.broadcastSse("action", evt, { scopeId: clean });
      this.webAdapter.broadcastState(clean);
    }
    if (!clean || mirrorToGlobal) {
      this.webAdapter.pushActionEvent(evtData);
    }
  }

  #detachExitedAppFromScopes(appQuery) {
    if (!appQuery) return;
    for (const [scopeId, rec] of this.#previewScopes.entries()) {
      if (!rec.activeApp || !this.#isSameAppInScope(appQuery, rec)) continue;
      rec.activeSelectionEpoch += 1;
      const exitedLabel = rec.appDisplayName || rec.activeApp;
      rec.activeApp = null;
      rec.appDisplayName = null;
      rec.bundleId = null;
      rec.pid = null;
      rec.windowId = null;
      rec.pinnedWindowId = null;
      rec.targetKey = null;
      rec.windowTitle = null;
      rec.occludedNote = false;
      rec.activeSnapshotId = null;
      rec.frameWidth = 0;
      rec.frameHeight = 0;
      rec.frameLatencyMs = 0;
      rec.previewGeometry = null;
      rec.previewReadOnly = false;
      rec.previewReadOnlyReason = null;
      rec.availableWindows = [];
      rec.latestFrameBytes = null;
      rec.frameHistory = [];
      if (exitedLabel) {
        this.#pushScopedActionEvent(
          scopeId,
          {
            type: "setting",
            label: `应用已退出 · ${exitedLabel}（已停止后台同步）`,
            source: "ui",
          },
          { mirrorToGlobal: false }
        );
      } else {
        this.webAdapter.broadcastState(scopeId);
      }
    }
  }

  #ocuObservationStats;

  #syncTrustedAutomationPids(targetOverride = undefined) {
    const trustedPids = [
      process.pid,
      this.actionPeer?.child?.pid,
      this.streamPeer?.child?.pid,
      this.axBridge?.pid,
    ].filter((p) => Number(p) > 0);
    this.takeoverController?.setTrustedPids?.(trustedPids);
    const effectiveTarget =
      targetOverride !== undefined ? targetOverride : this.takeoverController?.activeTarget;
    void this.desktopHelperClient
      ?.setTakeoverTargets(effectiveTarget ? [effectiveTarget] : [], trustedPids)
      .catch(() => {});
  }

  #syncPreviewStateFields() {
    const geom = this.previewStreamManager.getActiveGeometry();
    const vs = this.previewStreamManager.getViewTransportSummary(geom?.targetKey || this.state.targetKey);
    const activeMetaWid = this.state.activeApp
      ? this.registry.getMeta(this.state.activeApp)?.windowId || null
      : null;
    this.state.targetKey = geom?.targetKey || null;
    this.state.geometryRev = geom?.geometryRev || 1;
    this.state.windowId =
      geom?.windowId > 0 ? geom.windowId : activeMetaWid || this.state.pinnedWindowId || null;
    this.state.availableWindows = this.previewStreamManager.availableWindows;
    this.state.previewGeometry = geom
      ? {
          brokerBootId: geom.brokerBootId,
          targetKey: geom.targetKey,
          pid: geom.pid,
          windowId: geom.windowId,
          explicitWindowId: geom.explicitWindowId,
          geometryRev: geom.geometryRev,
          windowBoundsPt: geom.windowBoundsPt,
          previewContentRectPt: geom.previewContentRectPt,
          previewPixelSize: geom.previewPixelSize,
          actionContentRectPt: geom.actionContentRectPt,
          actionPixelSize: geom.actionPixelSize,
          scaleFactor: geom.scaleFactor,
          readOnly: geom.readOnly,
          readOnlyReason: geom.readOnlyReason,
          deliveryRoute: geom.deliveryRoute,
        }
      : null;
    this.state.previewReadOnly = Boolean(geom?.readOnly);
    this.state.previewReadOnlyReason = geom?.readOnlyReason || null;
    this.state.streamPaused = Boolean(vs.streamPaused);
    this.state.streamPausedReason = vs.streamPaused ? vs.reason || "stream_paused" : null;
    this.state.videoTransport = vs.transport || "jpeg";
  }

  #isJxaWindowPostTrusted() {
    return evaluateJxaPostTrust({
      axBridge: this.axBridge,
      cachedAccessibility: this.state.permissions.accessibility,
      hasCustomWindowTransport:
        this.windowClickFn !== tryWindowPostClick || this.windowScrollFn !== tryWindowScroll,
    });
  }

  async #refreshActivePreviewGeometry({
    app = this.state.activeApp,
    pid: explicitPid = 0,
    windows = null,
    allowHelperQuery = true,
    selectAsActive = undefined,
    activate = undefined,
    readOnlyOverride = false,
    readOnlyReasonOverride = null,
    resolveReadOnlyOverride = null,
    preferredWindowId = null,
    scopeRec = null,
  } = {}) {
    const isScoped = Boolean(scopeRec);
    const shouldSelectAsActive = isScoped
      ? false
      : selectAsActive !== undefined
        ? Boolean(selectAsActive)
        : activate !== undefined
          ? Boolean(activate)
          : true;
    const viewState = scopeRec || this.state;
    const effectiveApp = app ?? viewState.activeApp;
    if (!effectiveApp) {
      if (isScoped) {
        this.#syncPreviewStateFieldsForScope(scopeRec, null, []);
      } else {
        this.previewStreamManager.clearActiveGeometry();
        this.#syncPreviewStateFields();
      }
      return { geometry: null, notFound: false };
    }
    if (this.state.permissions.accessibility === null && typeof this.permissionsFn === "function") {
      await this.#refreshPermissionsQuietly().catch(() => {});
    }
    const meta = this.registry.getMeta(effectiveApp);
    const sameActive = isScoped
      ? this.#isSameAppInScope(effectiveApp, scopeRec)
      : this.#isSameActiveApp(effectiveApp);
    const pid = Number(explicitPid || 0) || meta?.pid || (sameActive ? viewState.pid : 0) || 0;
    const processToken = meta?.processToken || null;

    let liveWindows = Array.isArray(windows) ? windows : null;
    if (!liveWindows && allowHelperQuery && this.desktopHelperClient?.available && pid > 0) {
      liveWindows = await this.desktopHelperClient.listWindows(pid).catch(() => []);
    }

    const scopeProvenWid = isScoped
      ? sameActive && Number(viewState.windowId) > 0
        ? Number(viewState.windowId)
        : Number(preferredWindowId) > 0
          ? Number(preferredWindowId)
          : null
      : Number(preferredWindowId) > 0
        ? Number(preferredWindowId)
        : null;

    const selection = this.previewStreamManager.selectTargetWindow({
      pid,
      meta,
      explicitWindowId: viewState.pinnedWindowId,
      preferredWindowId: scopeProvenWid,
      ignoreMetaWindowId: isScoped,
      windows: liveWindows || [],
    });
    if (selection.notFound) {
      if (isScoped) {
        this.#syncPreviewStateFieldsForScope(scopeRec, null, selection.availableWindows || []);
      } else {
        if (shouldSelectAsActive) {
          this.previewStreamManager.clearActiveGeometry();
        }
        this.#syncPreviewStateFields();
      }
      return { geometry: null, notFound: true, selection };
    }

    const selected = selection.selected;
    const selectedWid =
      selected?.windowId ||
      viewState.pinnedWindowId ||
      scopeProvenWid ||
      (!isScoped ? meta?.tinyWindowOverride?.wid || meta?.windowId || 0 : 0) ||
      (sameActive ? viewState.windowId : 0) ||
      0;

    const metaWid = Number(meta?.tinyWindowOverride?.wid || meta?.windowId || 0);
    const canUseMetaBounds =
      !isScoped || !(selectedWid > 0) || !(metaWid > 0) || metaWid === selectedWid;
    const windowBoundsPt =
      selected?.boundsPt ||
      (canUseMetaBounds
        ? normalizeRectPt(meta?.tinyWindowOverride?.bounds) || normalizeRectPt(meta?.windowBounds)
        : null) ||
      null;

    if (!windowBoundsPt) {
      if (isScoped) {
        this.#syncPreviewStateFieldsForScope(scopeRec, null, selection.availableWindows || []);
        return { geometry: null, notFound: false, selection };
      }
      if (shouldSelectAsActive) {
        this.previewStreamManager.clearActiveGeometry();
      }
      this.#syncPreviewStateFields();
      return { geometry: this.previewStreamManager.getActiveGeometry(), notFound: false, selection };
    }

    const jxaTrusted = this.#isJxaWindowPostTrusted();
    const actionShot = meta?.actionScreenshotMeta || null;
    const shotProof = !selection.explicitWindowId
      ? this.registry.evaluateActionScreenshotProof(meta, {
          pid,
          expectedPeerInstanceId: this.actionPeer?.agentInstanceId || null,
          targetWindowId: selectedWid,
          windowSize: windowBoundsPt,
          requireSingleWindow: true,
          requirePositiveWid: true,
        })
      : null;
    const ocuActionProven = shotProof?.proven
      ? {
          pid: shotProof.shotMeta?.pid || pid,
          processToken: shotProof.shotMeta?.processToken || processToken,
          windowId: shotProof.shotWindowId || 0,
          pixelSize: { width: shotProof.width, height: shotProof.height },
        }
      : false;
    const helperWindows = selection.availableWindows || [];
    const helperSingleWin = Boolean(
      helperWindows.length === 1 && selectedWid > 0 && Number(helperWindows[0]?.windowId) === selectedWid
    );
    const singleWindowProven = Boolean(
      helperWindows.length > 0
        ? helperSingleWin &&
            (!shotProof?.shotMeta ||
              !Number.isInteger(shotProof.windowCount) ||
              shotProof.windowCount === 1)
        : shotProof?.sameWindowProven && shotProof?.singleWindowProven
    );

    const previewPixelSize =
      viewState.frameWidth > 0 && viewState.frameHeight > 0
        ? { width: viewState.frameWidth, height: viewState.frameHeight }
        : null;
    const actionPixelSize =
      actionShot?.width > 0 && actionShot?.height > 0
        ? { width: actionShot.width, height: actionShot.height }
        : meta?.actionFrameWidth > 0 && meta?.actionFrameHeight > 0
          ? { width: meta.actionFrameWidth, height: meta.actionFrameHeight }
          : null;

    const resolvedReadOnly =
      typeof resolveReadOnlyOverride === "function"
        ? resolveReadOnlyOverride({
            selectedWid,
            helperWinCount: helperWindows.length,
            selection,
          })
        : null;
    const effectiveReadOnlyOverride =
      resolvedReadOnly && resolvedReadOnly.readOnlyOverride !== undefined
        ? resolvedReadOnly.readOnlyOverride
        : readOnlyOverride;
    const effectiveReadOnlyReasonOverride =
      resolvedReadOnly && resolvedReadOnly.readOnlyReasonOverride !== undefined
        ? resolvedReadOnly.readOnlyReasonOverride
        : readOnlyReasonOverride;

    const geom = this.previewStreamManager.syncActiveGeometry({
      pid,
      processToken,
      windowId: selectedWid,
      explicitWindowId: selection.explicitWindowId,
      windowBoundsPt,
      previewPixelSize,
      actionPixelSize,
      jxaTrusted,
      singleWindowProven,
      ocuActionProven,
      readOnlyOverride: effectiveReadOnlyOverride,
      readOnlyReasonOverride: effectiveReadOnlyReasonOverride,
      selectAsActive: shouldSelectAsActive,
    });
    if (selected?.title && sameActive) {
      viewState.windowTitle = selected.title;
    }
    if (isScoped) {
      this.#syncPreviewStateFieldsForScope(scopeRec, geom, selection.availableWindows || []);
    } else {
      this.#syncPreviewStateFields();
    }
    return { geometry: geom, notFound: false, selection };
  }

  #onSecurityPromptProtectedPush(state) {
    this.focusPolicyGuard?.invalidateForSecurityPrompt?.("security_prompt");
    if (state?.status === "unknown" && state?.reason === "locked") {
      this.#screenLockedBackoff = true;
      try {
        void this.takeoverController?.requestPause?.({
          reason: "screen_locked",
          source: "security_prompt_monitor",
        });
      } catch {}
    }
  }

  #syncTakeoverStateFields() {
    const tk = this.takeoverController.publicState();
    this.state.paused = tk.paused;
    this.state.pausePhase = tk.pausePhase;
    this.state.pauseEpoch = tk.pauseEpoch;
    this.state.pauseReason = tk.pauseReason;
    this.state.pauseDetail = tk.pauseDetail;
    this.state.takeoverMode = tk.takeoverMode;
    this.state.emergencyHotkey = tk.emergencyHotkey;
  }

  #syncTakeoverStateAndBroadcast() {
    this.#syncTakeoverStateFields();
    this.webAdapter?.broadcastState();
  }

  #onTakeoverPauseLatched({ pauseDetail, intent } = {}) {
    this.#syncTakeoverStateFields();
    if (intent?.transfersFocusToTarget) {
      this.focusPolicyGuard.cancelForHumanTargetTakeover(intent.targetPid || pauseDetail?.targetPid || null);
    }
    if (this.replManager && typeof this.replManager.abortAllForPause === "function") {
      this.replManager.abortAllForPause(pauseDetail?.label || "人类接管已暂停");
    }
    this.webAdapter?.pushActionEvent({
      type: "takeover",
      label: `[人类接管已暂停] ${pauseDetail?.label || "已暂停 AI 操作"}`,
      source: pauseDetail?.source || "ui",
      targetApp: pauseDetail?.targetApp || this.state.bundleId || this.state.activeApp,
      globalBroadcast: true,
    });
  }

  get webPort() {
    return this.webAdapter.webPort;
  }

  set webPort(port) {
    this.webAdapter.webPort = port;
  }

  get httpServer() {
    return this.webAdapter.httpServer;
  }

  get sseClients() {
    return this.webAdapter.sseClients;
  }

  get latestFrameBytes() {
    return this.webAdapter.latestFrameBytes;
  }

  #isSameActiveApp(appQuery) {
    return this.registry.isSameApp(appQuery, this.state);
  }

  #buildTargetFocusInfo(app) {
    const meta = this.registry.getMeta(app);
    const sameActive = this.#isSameActiveApp(app);
    return {
      appQuery: app,
      pid: meta?.pid || (sameActive ? this.state.pid : null),
      processToken: meta?.processToken || null,
      windowId: meta?.windowId || (sameActive ? this.state.windowId : null),
      bundleId: meta?.bundleId || (sameActive ? this.state.bundleId : null),
      appDisplayName: meta?.appDisplayName || (sameActive ? this.state.appDisplayName : null),
    };
  }

  #runSerializedAction(fn) {
    const task = this.#actionQueue.then(async () => {
      this.#activeActionCount += 1;
      try {
        return await fn();
      } finally {
        this.#activeActionCount -= 1;
      }
    });
    this.#actionQueue = task.catch(() => {});
    return task;
  }

  /**
   * Check if `appQuery` is currently running without launching it.
   */
  async #checkAppRunning(peer, appQuery, { signal = null } = {}) {
    if (!appQuery) return { running: false, pid: null, apps: [] };
    const cached = this.registry.getMeta(appQuery);
    if (cached?.pid && isProcessAlive(cached.pid)) {
      let tokenValid = true;
      if (cached.processToken && typeof this.registry.resolveProcessIdentity === "function") {
        const liveIdent = await this.registry.resolveProcessIdentity(cached.pid).catch(() => null);
        if (!liveIdent || liveIdent.alive === false || liveIdent.pid !== cached.pid || liveIdent.processToken !== cached.processToken) {
          tokenValid = false;
        }
      }
      if (tokenValid) {
        return { running: true, pid: cached.pid, apps: null };
      }
    }
    try {
      const listRes = await raceWithReadOnlyAbort(
        peer.callTool("list_apps", {}, 4_000, { signal }),
        signal,
        this.takeoverController.pauseEpoch
      );
      const rawListText = extractResultText(listRes);
      const parsed = parseAppsList(rawListText);
      const runningEntries = parsed.filter((a) => a.isRunning);
      this.state.runningApps = runningEntries;
      const match =
        findRunningApp(parsed, appQuery) ||
        (cached?.bundleId ? findRunningApp(parsed, cached.bundleId) : null) ||
        (cached?.appDisplayName ? findRunningApp(parsed, cached.appDisplayName) : null);
      if (match) {
        return { running: true, pid: match?.pid || null, match, apps: parsed };
      }
      const isExplicitEmptyList = /^No running top-level apps/iu.test(rawListText.trim());
      if (
        runningEntries.length === 0 &&
        !isExplicitEmptyList &&
        typeof this.runningAppIdentityFn === "function"
      ) {
        const fallbackIdent = await this.runningAppIdentityFn(appQuery, {
          axBridge: this.axBridge,
        }).catch(() => null);
        if (fallbackIdent?.pid > 0 && fallbackIdent.alive !== false) {
          return { running: true, pid: fallbackIdent.pid, match: fallbackIdent, apps: parsed };
        }
      }
      return { running: false, pid: null, match: null, apps: parsed };
    } catch (err) {
      if (isTakeoverAbortedError(err) || err?.aborted) throw err;
      if (typeof this.runningAppIdentityFn === "function") {
        const fallbackIdent = await this.runningAppIdentityFn(appQuery, {
          axBridge: this.axBridge,
        }).catch(() => null);
        if (fallbackIdent?.pid > 0 && fallbackIdent.alive !== false) {
          return { running: true, pid: fallbackIdent.pid, match: fallbackIdent, apps: null };
        }
      }
      return { running: null, unknown: true, pid: null, apps: null };
    }
  }

  /**
   * Detach activeApp cleanly when the user or an action quits the target application,
   * preventing live stream or UI interactions from calling `get_app_state` and auto-relaunching it.
   */
  #detachExitedActiveApp(runningApps = null) {
    this.#activeSelectionEpoch += 1;
    const exitedApp = this.state.activeApp;
    const exitedBundleId = this.state.bundleId;
    const exitedLabel = this.state.appDisplayName || this.state.activeApp;
    this.registry.deleteMeta(this.state.activeApp);
    this.registry.deleteMeta(this.state.bundleId);
    this.registry.deleteMeta(this.state.appDisplayName);

    this.state.activeApp = null;
    this.state.appDisplayName = null;
    this.state.bundleId = null;
    this.state.pid = null;
    this.state.windowId = null;
    this.state.pinnedWindowId = null;
    this.state.windowTitle = null;
    this.state.occludedNote = false;
    this.state.activeSnapshotId = null;
    this.state.frameWidth = 0;
    this.state.frameHeight = 0;
    this.state.frameLatencyMs = 0;
    this.previewStreamManager.clearActiveGeometry();
    this.#syncPreviewStateFields();
    this.webAdapter.clearFrameAndStopStream();
    if (Array.isArray(runningApps)) {
      this.state.runningApps = runningApps;
    }
    if (exitedLabel) {
      this.webAdapter.pushActionEvent({
        type: "setting",
        label: `应用已退出 · ${exitedLabel}（已停止后台同步）`,
        source: "ui",
      });
    } else {
      this.webAdapter.broadcastState(null);
    }
    this.#detachExitedAppFromScopes(exitedBundleId || exitedApp);
  }

  #isTinyFloatingImage(result) {
    const img = extractResultImage(result);
    if (!img?.data) return false;
    const dims = parseImageDimensions(Buffer.from(img.data, "base64"));
    return Boolean(dims && (dims.width < 200 || dims.height < 200));
  }

  #isMiniDialogSnapshot(result, text = null) {
    const snapText = typeof text === "string" ? text : extractResultText(result);
    if (!snapText) return false;
    const img = extractResultImage(result);
    const dims = img?.data ? parseImageDimensions(Buffer.from(img.data, "base64")) : null;
    return isMiniEmptyDialogSnapshot(snapText, dims);
  }

  async #upgradeTinyFloatingWindowResult(result, fallbackPid = null) {
    if (!result || result.isError || typeof this.mainWindowFallbackFn !== "function") {
      return { result, override: null };
    }
    const img = extractResultImage(result);
    if (!img?.data || (!this.#isTinyFloatingImage(result) && !this.#isMiniDialogSnapshot(result))) {
      return { result, override: null };
    }
    const meta = parseSnapshotMetadata(extractResultText(result));
    const pid = meta.pid || fallbackPid;
    if (!Number.isInteger(pid) || pid <= 0) return { result, override: null };
    const replacement = await this.mainWindowFallbackFn(pid);
    if (!replacement?.data || !Array.isArray(result.content)) return { result, override: null };

    const repDims = parseImageDimensions(Buffer.from(replacement.data, "base64"));
    const override = replacement.bounds
      ? {
          wid: replacement.wid || null,
          bounds: replacement.bounds,
          imgWidth: replacement.imgWidth || repDims?.width || replacement.bounds.width,
          imgHeight: replacement.imgHeight || repDims?.height || replacement.bounds.height,
          windowTitle: replacement.windowTitle || null,
        }
      : null;

    const noteLine = override
      ? `[Main Window wid=${override.wid} (${override.bounds.width}x${override.bounds.height}) — ignored tiny floating widget]`
      : null;

    let annotatedText = false;
    const nextContent = result.content.map((item) => {
      if (item === img) {
        return {
          type: "image",
          mimeType: replacement.mimeType || "image/jpeg",
          data: replacement.data,
        };
      }
      if (!annotatedText && noteLine && item?.type === "text" && typeof item.text === "string") {
        annotatedText = true;
        return { ...item, text: `${noteLine}\n${item.text}` };
      }
      return item;
    });

    return {
      result: { ...result, content: nextContent },
      override,
    };
  }

  /**
   * Read-only non-activating `get_app_state` wrapper (`window_placement: "keep"` = `.readOnly`).
   */
  async #wakeRendererWithSafetyGate(
    pid,
    processToken,
    { allowWake = true, operation = null } = {}
  ) {
    if (!allowWake) {
      return { supported: false, changed: false, enabled: false, skippedReason: "disabled" };
    }
    if (!(Number(pid) > 0)) {
      return { supported: false, changed: false, enabled: false, skippedReason: "missing_pid" };
    }
    if (!processToken) {
      return {
        supported: false,
        changed: false,
        enabled: false,
        skippedReason: "missing_process_token",
      };
    }
    if (operation?.isAi && this.takeoverController.paused) {
      return { supported: false, changed: false, enabled: false, skippedReason: "paused" };
    }
    const pauseEpoch = this.takeoverController?.pauseEpoch ?? null;
    const hasSecurityPromptChannel = hasActiveSecurityPromptChannel({
      explicitSecurityPromptGuard: this.#explicitSecurityPromptGuard,
      desktopHelperClient: this.desktopHelperClient,
      axBridge: this.axBridge,
    });
    let permit = null;
    if (this.securityPromptGuard && hasSecurityPromptChannel && operation?.isAi) {
      try {
        permit = await this.securityPromptGuard.prepareDispatchPermit(
          {
            routeKind: "ensure_manual_ax",
            pid: Number(pid),
            windowId: null,
            requiresForegroundFocus: false,
          },
          { pauseEpoch }
        );
      } catch (err) {
        if (err?.code === "SECURITY_PROMPT_PROTECTED" || err?.code === "SECURITY_PROMPT_UNVERIFIED") {
          this.actionMetrics.recordPromptRefusal();
          return {
            supported: false,
            changed: false,
            enabled: false,
            skippedReason: err.code.toLowerCase(),
          };
        }
        throw err;
      }
    }
    const beforeWriteCheck = () => {
      if (operation?.isAi) {
        this.takeoverController.assertMayDispatch(operation, { isRead: false });
      }
      if (permit && this.securityPromptGuard) {
        this.securityPromptGuard.assertPermitValidSync(permit, { pauseEpoch });
      }
    };
    const wakePromise = this.registry.ensureRendererAxAwake(pid, processToken, {
      beforeWriteCheck,
    });
    try {
      const wake = await (operation
        ? this.takeoverController.trackNativeWrite(operation, wakePromise, {
            routeKey: "ax:ensure_manual",
          })
        : wakePromise);
      return wake || { supported: false, changed: false, enabled: false };
    } catch (err) {
      if (err?.code === "SECURITY_PROMPT_PROTECTED" || err?.code === "SECURITY_PROMPT_UNVERIFIED") {
        this.actionMetrics.recordPromptRefusal();
        return {
          supported: false,
          changed: false,
          enabled: false,
          skippedReason: err.code.toLowerCase(),
        };
      }
      if (
        operation?.isAi &&
        this.takeoverController.paused &&
        (isTakeoverAbortedError(err) || err?.aborted)
      ) {
        return { supported: false, changed: false, enabled: false, skippedReason: "paused" };
      }
      throw err;
    }
  }

  async #safeGetAppState(
    peer,
    rawArgs = {},
    {
      updateActiveApp = true,
      allowLaunch = false,
      observationalOnly = false,
      preserveScreenshotState = false,
      preservePinnedWindow = false,
      timeoutMs = null,
      operation = null,
      previewScope = null,
      scopeOnly = false,
      onActionFrame = null,
    } = {}
  ) {
    const app = rawArgs.app;
    const {
      allow_launch: _allowLaunch,
      allow_renderer_wake: rawAllowRendererWake,
      ...nativeSafeArgs
    } = rawArgs || {};
    const argsWithReadOnly = {
      ...nativeSafeArgs,
      window_placement: "keep",
    };
    const allowRendererWake = !observationalOnly && rawAllowRendererWake !== false;
    const canMutateForRead =
      !observationalOnly && allowLaunch && (!operation?.isAi || !this.takeoverController.paused);
    const peerReadOnly = Boolean(
      observationalOnly || argsWithReadOnly.include_ax === false || (!canMutateForRead && !allowRendererWake)
    );
    let wakeSkippedReason = null;

    const opSignal = operation?.signal || null;
    if (app) {
      const check = await this.#checkAppRunning(peer, app, { signal: opSignal });
      if (check.running === false) {
        if (!canMutateForRead) {
          if (this.#isSameActiveApp(app)) {
            this.#detachExitedActiveApp(check.apps?.filter((a) => a.isRunning));
          } else {
            this.#detachExitedAppFromScopes(app);
          }
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: `Target app ${app} is not running (allow_launch is false; pass allow_launch: true to launch it in the background).`,
              },
            ],
          };
        }
        if (operation?.isAi) {
          this.takeoverController.assertMayDispatch(operation, { isRead: false });
        }
        const launchPromise = launchAppInBackground(app);
        await (operation
          ? this.takeoverController.trackNativeWrite(operation, launchPromise, {
              routeKey: "app:launch_in_background",
            })
          : launchPromise);
      }
    }

    if (allowRendererWake && peer === this.actionPeer && argsWithReadOnly.include_ax !== false && app) {
      const preCached = this.registry.getMeta(app);
      if (preCached?.pid > 0) {
        const wake = await this.#wakeRendererWithSafetyGate(preCached.pid, preCached.processToken, {
          allowWake: allowRendererWake,
          operation,
        });
        if (wake?.skippedReason && wake.skippedReason !== "missing_process_token") {
          wakeSkippedReason = wake.skippedReason;
        }
      }
    }

    const capturePreShotObs = async () => {
      if (peer !== this.actionPeer || argsWithReadOnly.include_screenshot === false || !app) {
        return { obs: null, hadPrePid: false };
      }
      let prePid =
        this.registry.getMeta(app)?.pid || (this.#isSameActiveApp(app) ? this.state.pid : null) || 0;
      if (!(prePid > 0) && typeof this.runningAppIdentityFn === "function") {
        const preIdentity = await this.runningAppIdentityFn(app, { axBridge: this.axBridge }).catch(
          () => null
        );
        prePid = Number(preIdentity?.pid || 0);
      }
      if (!(prePid > 0)) return { obs: null, hadPrePid: false };
      const obs = await this.registry
        .captureWindowObservation(app, { pid: prePid, desktopHelperClient: this.desktopHelperClient })
        .catch(() => null);
      return { obs, hadPrePid: true };
    };

    if (operation?.isAi) {
      this.takeoverController.assertMayDispatch(operation, { isRead: true });
    }

    const t0 = Date.now();
    let result;
    let capturedPeerInstanceId = null;
    let preObsRes = await capturePreShotObs();
    const callTimeout = Number(timeoutMs) > 0 ? Math.max(50, Math.min(12_000, timeoutMs)) : undefined;
    const deadlineAt = callTimeout ? t0 + callTimeout : null;
    const remTimeout = () => (deadlineAt ? Math.max(60, deadlineAt - Date.now()) : undefined);
    const callReadState = async (customTimeout = remTimeout()) =>
      raceWithReadOnlyAbort(
        peer.callTool("get_app_state", argsWithReadOnly, customTimeout, {
          signal: opSignal,
          readOnly: peerReadOnly,
        }),
        opSignal,
        this.takeoverController.pauseEpoch
      );
    try {
      result = await callReadState(callTimeout);
      capturedPeerInstanceId = peer?.agentInstanceId || null;
    } catch (err) {
      if (LOCKED_SESSION_POSIX_RE.test(String(err?.message || ""))) {
        this.#screenLockedBackoff = true;
        return {
          isError: true,
          content: [{ type: "text", text: LOCKED_SESSION_MESSAGE }],
        };
      }
      throw err;
    }
    this.#screenLockedBackoff = false;
    let text = extractResultText(result);

    if (
      result?.isError &&
      app &&
      !LOCKED_SESSION_POSIX_RE.test(text) &&
      (!deadlineAt || Date.now() + 120 < deadlineAt)
    ) {
      const errCheck = await this.#checkAppRunning(peer, app, { signal: opSignal });
      try {
        if (errCheck.running === true) {
          if (allowRendererWake && (!operation?.isAi || !this.takeoverController.paused)) {
            if (operation?.isAi) {
              this.takeoverController.assertMayDispatch(operation, { isRead: false });
            }
            const cached = this.registry.getMeta(app);
            const unhidePromise = unhideAppWithoutActivating(cached?.pid, app);
            await (operation
              ? this.takeoverController.trackNativeWrite(operation, unhidePromise, {
                  routeKey: "app:unhide",
                })
              : unhidePromise);
            if (operation?.isAi) {
              this.takeoverController.assertMayDispatch(operation, { isRead: true });
            }
            preObsRes = await capturePreShotObs();
            result = await callReadState();
            capturedPeerInstanceId = peer?.agentInstanceId || null;
            text = extractResultText(result);
          }
        } else if (errCheck.running === false && canMutateForRead) {
          if (operation?.isAi) {
            this.takeoverController.assertMayDispatch(operation, { isRead: false });
          }
          const launchRetryPromise = launchAppInBackground(app);
          await (operation
            ? this.takeoverController.trackNativeWrite(operation, launchRetryPromise, {
                routeKey: "app:launch_in_background",
              })
            : launchRetryPromise);
          if (operation?.isAi) {
            this.takeoverController.assertMayDispatch(operation, { isRead: true });
          }
          preObsRes = await capturePreShotObs();
          result = await callReadState();
          capturedPeerInstanceId = peer?.agentInstanceId || null;
          text = extractResultText(result);
        }
      } catch (retryErr) {
        if (LOCKED_SESSION_POSIX_RE.test(String(retryErr?.message || ""))) {
          this.#screenLockedBackoff = true;
          return {
            isError: true,
            content: [{ type: "text", text: LOCKED_SESSION_MESSAGE }],
          };
        }
        throw retryErr;
      }
    }

    let tinyWindowOverride = null;
    const needsTinyOrMiniDialogRecovery =
      !result?.isError &&
      ((argsWithReadOnly.include_screenshot !== false && this.#isTinyFloatingImage(result)) ||
        this.#isMiniDialogSnapshot(result, text));
    if (needsTinyOrMiniDialogRecovery) {
      const fallbackPid =
        parseSnapshotMetadata(text).pid ||
        this.registry.getMeta(app)?.pid ||
        (this.#isSameActiveApp(app) ? this.state.pid : null);
      if (
        allowRendererWake &&
        peer === this.actionPeer &&
        fallbackPid > 0 &&
        typeof this.promoteMainWindowFn === "function" &&
        !(operation?.isAi && this.takeoverController.paused) &&
        (!deadlineAt || Date.now() + 120 < deadlineAt)
      ) {
        if (operation?.isAi) {
          this.takeoverController.assertMayDispatch(operation, { isRead: false });
        }
        const promotePromise = this.promoteMainWindowFn(fallbackPid);
        const promoted = await (operation
          ? this.takeoverController.trackNativeWrite(operation, promotePromise, {
              routeKey: "ax:promote_main_window",
            })
          : promotePromise);
        if (promoted && (!deadlineAt || Date.now() + 100 < deadlineAt)) {
          if (operation?.isAi) {
            this.takeoverController.assertMayDispatch(operation, { isRead: true });
          }
          preObsRes = await capturePreShotObs();
          const retryRes = await callReadState().catch((err) => {
            if (isTakeoverAbortedError(err) || err?.aborted) throw err;
            return null;
          });
          if (retryRes && !retryRes.isError) {
            result = retryRes;
            capturedPeerInstanceId = peer?.agentInstanceId || null;
            text = extractResultText(result);
          }
        }
      }
      if (
        !observationalOnly &&
        argsWithReadOnly.include_screenshot !== false &&
        (this.#isTinyFloatingImage(result) || this.#isMiniDialogSnapshot(result, text))
      ) {
        if (this.#isMiniDialogSnapshot(result, text)) {
          this.actionMetrics.recordNativeDialogTransition();
        }
        const upgraded = await this.#upgradeTinyFloatingWindowResult(result, fallbackPid);
        result = upgraded.result;
        text = extractResultText(result);
        tinyWindowOverride = upgraded.override;
      }
    }

    if (!result?.isError) {
      let meta = parseSnapshotMetadata(text);
      if (tinyWindowOverride?.windowTitle) {
        meta.windowTitle = tinyWindowOverride.windowTitle;
      }
      const targetPid = meta.pid || this.registry.getMeta(app)?.pid || null;
      const procIdentity =
        peer === this.actionPeer &&
        targetPid &&
        typeof this.registry.resolveProcessIdentity === "function"
          ? await this.registry.resolveProcessIdentity(targetPid)
          : null;

      if (
        allowRendererWake &&
        peer === this.actionPeer &&
        argsWithReadOnly.include_ax !== false &&
        targetPid
      ) {
        const wake = await this.#wakeRendererWithSafetyGate(targetPid, procIdentity?.processToken, {
          allowWake: allowRendererWake,
          operation,
        });
        if (wake?.skippedReason && wake.skippedReason !== "missing_process_token") {
          wakeSkippedReason = wake.skippedReason;
        }
        if (wake?.changed && (!deadlineAt || Date.now() + 120 < deadlineAt)) {
          await new Promise((r) => setTimeout(r, 35));
          if (operation?.isAi) {
            this.takeoverController.assertMayDispatch(operation, { isRead: true });
          }
          preObsRes = await capturePreShotObs();
          const wokenRes = await callReadState().catch((err) => {
            if (isTakeoverAbortedError(err) || err?.aborted) throw err;
            return null;
          });
          if (wokenRes && !wokenRes.isError) {
            capturedPeerInstanceId = peer?.agentInstanceId || null;
            if (
              argsWithReadOnly.include_screenshot !== false &&
              (this.#isTinyFloatingImage(wokenRes) || this.#isMiniDialogSnapshot(wokenRes))
            ) {
              const upgradedWake = await this.#upgradeTinyFloatingWindowResult(wokenRes, targetPid);
              result = upgradedWake.result;
              tinyWindowOverride = upgradedWake.override;
            } else {
              result = wokenRes;
              if (argsWithReadOnly.include_screenshot !== false) {
                tinyWindowOverride = null;
              }
            }
            text = extractResultText(result);
            meta = parseSnapshotMetadata(text);
            if (tinyWindowOverride?.windowTitle) {
              meta.windowTitle = tinyWindowOverride.windowTitle;
            }
          }
        }
      }

      const latencyMs = Date.now() - t0;
      const img = extractResultImage(result);
      const imgBytes = img?.data ? Buffer.from(img.data, "base64") : null;
      const imgDims = imgBytes ? parseImageDimensions(imgBytes) : null;
      const imgDigest = imgBytes ? computeFrameDigest(imgBytes) : undefined;
      meta.peerInstanceId = capturedPeerInstanceId;
      if (
        peer === this.actionPeer &&
        argsWithReadOnly.include_screenshot !== false &&
        !tinyWindowOverride &&
        targetPid > 0 &&
        imgDims?.width > 0 &&
        imgDims?.height > 0 &&
        typeof this.registry.proveScreenshotWindowObservation === "function"
      ) {
        const proof = await this.registry.proveScreenshotWindowObservation(app, {
          pid: targetPid,
          imgDims,
          windowTitle: meta.windowTitle || "",
          appDisplayName: meta.appDisplayName || "",
          parsedWindowId: meta.windowId || null,
          preObs: preObsRes?.obs || null,
          hadPrePid: Boolean(preObsRes?.hadPrePid),
          desktopHelperClient: this.desktopHelperClient,
        });
        meta.windowCount = proof.windowCount;
        meta.singleWindowProven = proof.singleWindowProven;
        if (proof.proven) {
          meta.windowId = proof.windowId;
          meta.windowBounds = proof.windowBounds;
        } else {
          meta.windowId = null;
          meta.windowBounds = null;
        }
      }
      const merged = this.registry.recordMeta(app, meta, {
        fromActionPeer: peer === this.actionPeer,
        includeAx: argsWithReadOnly.include_ax !== false,
        includeScreenshot: argsWithReadOnly.include_screenshot !== false,
        preserveScreenshotState,
        actionDims: imgDims,
        imageDigest: argsWithReadOnly.include_screenshot !== false ? imgDigest : undefined,
        tinyWindowOverride:
          argsWithReadOnly.include_screenshot !== false ? tinyWindowOverride : undefined,
        // A failed fresh lookup must not inherit the prior PID generation.
        processToken: peer !== this.actionPeer ? undefined
          : procIdentity?.pid === (meta.pid || targetPid) && procIdentity?.alive !== false
            ? procIdentity?.processToken || null : null,
        source: "snapshot",
      });
      if (peer === this.actionPeer && imgDims && argsWithReadOnly.include_screenshot !== false) {
        onActionFrame?.(merged);
      }
      if (peer === this.actionPeer && argsWithReadOnly.include_ax !== false) {
        this.registry.bindSnapshotHandles(merged);
      }

      const scopeRec = previewScope ? this.#getOrCreatePreviewScope(previewScope) : null;
      if (scopeRec) {
        const shouldUpdateScope = scopeOnly
          ? updateActiveApp
          : Boolean(scopeRec.followAi || !scopeRec.activeApp);
        if (shouldUpdateScope) {
          const scopeSwitching = !this.#isSameAppInScope(merged.bundleId || app, scopeRec);
          if (scopeSwitching) {
            scopeRec.activeSelectionEpoch += 1;
            if (!preservePinnedWindow) {
              scopeRec.pinnedWindowId = null;
            }
            scopeRec.windowId = null;
            scopeRec.frameWidth = 0;
            scopeRec.frameHeight = 0;
          }
          scopeRec.activeApp = merged.bundleId || app;
          scopeRec.bundleId = merged.bundleId ?? (scopeSwitching ? null : scopeRec.bundleId);
          scopeRec.pid = merged.pid ?? (scopeSwitching ? null : scopeRec.pid);
          scopeRec.appDisplayName = merged.appDisplayName || app;
          scopeRec.windowTitle = merged.windowTitle ?? (scopeSwitching ? null : scopeRec.windowTitle);
          scopeRec.occludedNote = Boolean(merged.occludedNote);
          if (merged.snapshotId) {
            scopeRec.activeSnapshotId = merged.snapshotId;
          } else if (scopeSwitching) {
            scopeRec.activeSnapshotId = null;
          }
          scopeRec.lastActivityAt = Date.now();
          scopeRec.updatedAt = scopeRec.lastActivityAt;
        }
        if (
          img &&
          (!scopeRec.activeApp ||
            this.#isSameAppInScope(merged.bundleId || app, scopeRec) ||
            shouldUpdateScope)
        ) {
          const dims = parseImageDimensions(imgBytes);
          if (dims) {
            scopeRec.frameWidth = dims.width;
            scopeRec.frameHeight = dims.height;
          }
          await this.#refreshAndPublishPreviewFrame({
            app: merged.bundleId || app,
            pid: Number(merged.pid || scopeRec.pid || 0),
            img,
            latencyMs,
            provenWid: tinyWindowOverride
              ? Number(tinyWindowOverride.wid || 0) || null
              : merged?.actionScreenshotMeta?.windowIdProven
                ? Number(merged?.windowId || 0) || null
                : null,
            minWinCount: Number(merged?.actionScreenshotMeta?.windowCount || 0),
            forceCheckMultiWindow: !tinyWindowOverride,
            scopeRec,
          }).catch(() => {});
        } else if (shouldUpdateScope) {
          await this.#refreshActivePreviewGeometry({
            app: merged.bundleId || app,
            allowHelperQuery: true,
            scopeRec,
          }).catch(() => {});
        }
      }

      if (!scopeOnly) {
        if (updateActiveApp) {
          const switching = !this.#isSameActiveApp(merged.bundleId || app);
          if (switching) {
            this.#activeSelectionEpoch += 1;
            if (!preservePinnedWindow) {
              this.state.pinnedWindowId = null;
            }
            this.state.windowId = null;
            this.state.frameWidth = 0;
            this.state.frameHeight = 0;
          }
          this.state.activeApp = merged.bundleId || app;
          this.state.bundleId = merged.bundleId ?? (switching ? null : this.state.bundleId);
          this.state.pid = merged.pid ?? (switching ? null : this.state.pid);
          this.state.appDisplayName = merged.appDisplayName || app;
          this.state.windowTitle = merged.windowTitle ?? (switching ? null : this.state.windowTitle);
          this.state.occludedNote = Boolean(merged.occludedNote);
          if (merged.snapshotId) {
            this.state.activeSnapshotId = merged.snapshotId;
          } else if (switching) {
            this.state.activeSnapshotId = null;
          }
        }

        if (img && (!this.state.activeApp || this.#isSameActiveApp(merged.bundleId || app) || updateActiveApp)) {
          const dims = parseImageDimensions(imgBytes);
          if (dims) {
            this.state.frameWidth = dims.width;
            this.state.frameHeight = dims.height;
          }
          await this.#refreshAndPublishPreviewFrame({
            app: merged.bundleId || app,
            pid: Number(merged.pid || this.state.pid || 0),
            img,
            latencyMs,
            provenWid: tinyWindowOverride
              ? Number(tinyWindowOverride.wid || 0) || null
              : merged?.actionScreenshotMeta?.windowIdProven
                ? Number(merged?.windowId || 0) || null
                : null,
            minWinCount: Number(merged?.actionScreenshotMeta?.windowCount || 0),
            forceCheckMultiWindow: !tinyWindowOverride,
          }).catch(() => {});
        } else if (updateActiveApp) {
          await this.#refreshActivePreviewGeometry({
            app: merged.bundleId || app,
            allowHelperQuery: true,
            selectAsActive: true,
          }).catch(() => {});
        }
      }

      if (peer === this.actionPeer && argsWithReadOnly.include_ax !== false && merged.snapshotId) {
        result = appendResultFooter(
          result,
          `[Snapshot: ${merged.snapshotId}${merged.pid ? ` | PID: ${merged.pid}` : ""}${merged.windowTitle ? ` | Window: "${merged.windowTitle}"` : ""}]`
        );
      }
      if (wakeSkippedReason && argsWithReadOnly.include_ax !== false) {
        result = appendResultFooter(
          result,
          `[Renderer wake skipped: ${wakeSkippedReason}; partial/unwoken AX returned]`
        );
      }
      result = redactToolResultSecureText(result);
    }

    return result;
  }

  async #refreshPermissionsQuietly() {
    const now = Date.now();
    let jxaPerms = {
      platform: process.platform,
      accessibility: this.state.permissions.accessibility,
      screenRecording: this.state.permissions.screenRecording,
      checkedAt: now,
    };
    if (typeof this.permissionsFn === "function") {
      try {
        const perms = await this.permissionsFn({ axBridge: this.axBridge });
        if (perms && typeof perms === "object") {
          jxaPerms = {
            platform: perms.platform || process.platform,
            accessibility: perms.accessibility ?? this.state.permissions.accessibility,
            screenRecording: perms.screenRecording ?? this.state.permissions.screenRecording,
            checkedAt: perms.checkedAt || now,
          };
          this.state.permissions = {
            platform: jxaPerms.platform,
            accessibility: jxaPerms.accessibility,
            screenRecording: jxaPerms.screenRecording,
          };
        }
      } catch {}
    }

    const helperDiag = this.desktopHelperClient
      ? this.desktopHelperClient.getDiagnostics()
      : {
          available: false,
          reason: this.launchHelperOnStart === false ? "disabled" : "not_configured",
          bundleId: null,
          capabilities: {
            screenRecordingPreflight: null,
            inputMonitoringPreflight: null,
            accessibilityTrusted: null,
            mouseTapActive: false,
            keyTapActive: false,
            hotkeyActive: false,
            fallbackReason: "not_configured",
          },
        };
    const helperScreenRecording = helperDiag.available
      ? helperDiag.capabilities?.screenRecordingPreflight
      : null;
    const ocuStreamVerified = this.#ocuObservationStats.streamOk === true;
    const effectiveScreenRecording =
      helperScreenRecording === true || ocuStreamVerified
        ? true
        : jxaPerms.screenRecording;

    this.state.permissions = {
      platform: jxaPerms.platform,
      accessibility: jxaPerms.accessibility,
      screenRecording: effectiveScreenRecording,
    };

    const srAvail = existsSync(SCRIPT_RUNNER_APP_PATH) && existsSync(SCRIPT_RUNNER_BIN_PATH);
    const ocuActionComp = {
      status:
        this.#ocuObservationStats.actionOk === true
          ? "verified"
          : this.#ocuObservationStats.actionOk === false
            ? "degraded"
            : "unprobed",
      identity: "Open Computer Use.app",
      checkedAt: this.#ocuObservationStats.checkedAt || now,
      lastError: this.#ocuObservationStats.lastError,
    };
    const ocuStreamComp = {
      status:
        this.#ocuObservationStats.streamOk === true
          ? "verified"
          : this.#ocuObservationStats.streamOk === false
            ? "degraded"
            : "unprobed",
      identity: "Open Computer Use.app",
      checkedAt: this.#ocuObservationStats.checkedAt || now,
    };
    this.state.permissionComponents = {
      ocuAction: ocuActionComp,
      ocuStream: ocuStreamComp,
      ocu: {
        action: ocuActionComp,
        stream: ocuStreamComp,
      },
      jxa: {
        status: jxaPerms.accessibility === true ? "granted" : jxaPerms.accessibility === false ? "denied" : "unknown",
        identity: "/usr/bin/osascript",
        host: this.hostContext.host,
        hostAppName: this.hostContext.hostAppName,
        hostBundleId: this.hostContext.hostBundleId,
        standalone: this.hostContext.standalone,
        accessibility: jxaPerms.accessibility,
        screenRecording: jxaPerms.screenRecording,
        checkedAt: jxaPerms.checkedAt,
      },
      desktopHelper: {
        status: helperDiag.available
          ? helperDiag.capabilities.mouseTapActive || helperDiag.capabilities.keyTapActive
            ? "enhanced"
            : "baseline"
          : "unavailable",
        identity: helperDiag.bundleId || "CUADesktopHelper.app",
        reason: helperDiag.reason || helperDiag.capabilities?.fallbackReason || null,
        preflight: {
          screenRecording: helperDiag.capabilities?.screenRecordingPreflight ?? null,
          inputMonitoring: helperDiag.capabilities?.inputMonitoringPreflight ?? null,
          accessibility: helperDiag.capabilities?.accessibilityTrusted ?? null,
        },
        activeCapabilities: {
          mouseTapActive: Boolean(helperDiag.capabilities?.mouseTapActive),
          keyTapActive: Boolean(helperDiag.capabilities?.keyTapActive),
          hotkeyActive: Boolean(helperDiag.capabilities?.hotkeyActive),
          videoAvailable: Boolean(helperDiag.videoAvailable),
        },
        capabilities: helperDiag.capabilities,
        checkedAt: now,
      },
      scriptRunner: {
        status: srAvail ? "available" : "missing",
        identity: "CUAScriptRunner.app",
        checkedAt: now,
      },
    };
  }

  async getPermissionsReport() {
    return {
      ...this.state.permissions,
      version: 2,
      checkedAt: Date.now(),
      hostContext: this.hostContext,
      takeoverMode: this.state.takeoverMode,
      views: this.previewStreamManager.getViewDiagnostics(),
      components: this.state.permissionComponents || {},
    };
  }

  async #handleRequestPermission(kind, { openSettings = false } = {}) {
    if (!["accessibility", "screenRecording", "inputMonitoring", "all"].includes(kind)) {
      return { ok: false, error: "Unsupported permission kind" };
    }
    const helperAvailable = Boolean(this.desktopHelperClient && this.desktopHelperClient.available);
    if (!helperAvailable && !openSettings) {
      return { ok: false, error: "CUADesktopHelper 未连接或未安装" };
    }

    let helperRes = {};
    if (helperAvailable) {
      try {
        helperRes = await this.desktopHelperClient.requestPermission(kind);
      } catch (err) {
        if (kind === "all") {
          const results = {};
          for (const subKind of ["screenRecording", "inputMonitoring"]) {
            try {
              const subRes = await this.desktopHelperClient.requestPermission(subKind);
              results[subKind] = Boolean(subRes?.granted);
            } catch {}
          }
          helperRes = { kind: "all", results };
        } else if (!openSettings) {
          return {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      }
    }

    await this.#refreshPermissionsQuietly();
    this.webAdapter.broadcastState();

    let openedSettings = null;
    if (openSettings && typeof this.openPermissionSettingsFn === "function") {
      const targetKind =
        kind === "all"
          ? collectMissingPermissions(this.state.permissions, this.state.permissionComponents)[0] ||
            "accessibility"
          : kind;
      openedSettings = await this.openPermissionSettingsFn(targetKind);
    }

    return {
      ok: true,
      kind,
      ...helperRes,
      ...(openedSettings ? { openedSettings } : {}),
      permissions: await this.getPermissionsReport(),
    };
  }

  async #handleOpenPermissionSettings(kind) {
    if (!getPermissionSettingsUrl(kind)) {
      return { ok: false, error: "Unsupported permission kind" };
    }
    const res =
      typeof this.openPermissionSettingsFn === "function"
        ? await this.openPermissionSettingsFn(kind)
        : { ok: false, error: "openPermissionSettingsFn unavailable" };
    return {
      ...res,
      permissions: await this.getPermissionsReport(),
    };
  }

  async #handleSettingsUpdate(data = {}) {
    const scopeId = sanitizePreviewScope(data.scopeId || "") || null;
    if (typeof data.followAi === "boolean") {
      if (scopeId) {
        const scopeRec = this.#getOrCreatePreviewScope(scopeId);
        scopeRec.followAi = data.followAi;
      } else {
        this.state.followAi = data.followAi;
      }
    }
    if (typeof data.paused === "boolean") {
      if (data.paused) {
        this.takeoverController.requestPause({
          reason: "manual_pause",
          source: "ui",
          rule: "manual_pause",
          label: "已手动暂停 AI 操作",
          transfersFocusToTarget: false,
        });
      } else {
        const res = await this.takeoverController.resume({
          expectedPauseEpoch: data.expectedPauseEpoch ?? null,
        });
        this.#syncTakeoverStateFields();
        this.webAdapter.broadcastState();
        return res;
      }
    }
    this.#syncTakeoverStateFields();
    if (typeof data.paused === "boolean") {
      this.webAdapter.broadcastState();
    } else {
      this.webAdapter.broadcastState(scopeId);
    }
    return { ok: true, ...this.takeoverController.publicState() };
  }

  async #handleTakeoverClaim(data = {}) {
    const scopeId = sanitizePreviewScope(data.scopeId || "") || null;
    const scopeRec = scopeId ? this.#getPreviewScope(scopeId) : null;
    const viewState = scopeId ? scopeRec : this.state;
    const explicitApp = typeof data.app === "string" ? data.app.trim() : "";
    const isSame = (t) =>
      scopeId ? Boolean(scopeRec && this.#isSameAppInScope(t, scopeRec)) : this.#isSameActiveApp(t);
    if (scopeId && explicitApp) {
      if (!scopeRec || !scopeRec.activeApp || !this.#isSameAppInScope(explicitApp, scopeRec)) {
        const err = new Error("Active app changed before interaction; ignored stale target");
        err.statusCode = 409;
        throw err;
      }
    } else if (
      !scopeId &&
      data.requireActiveMatch &&
      explicitApp &&
      viewState?.activeApp &&
      !isSame(explicitApp)
    ) {
      const err = new Error("Active app changed before interaction; ignored stale target");
      err.statusCode = 409;
      throw err;
    }
    const targetApp = explicitApp || viewState?.activeApp || null;
    const targetMeta = targetApp ? this.registry.getMeta(targetApp) : null;
    const out = this.takeoverController.requestPause({
      reason: String(data.reason || "ui_interact"),
      source: "ui",
      rule: String(data.rule || "ui_interact_claim"),
      label: String(data.label || "小窗操作接管已暂停 AI"),
      intentId: typeof data.intentId === "string" ? data.intentId : null,
      targetApp: targetMeta?.bundleId || targetApp,
      targetPid:
        targetMeta?.pid ||
        (targetApp && isSame(targetApp) ? viewState?.pid : null),
      transfersFocusToTarget: false,
    });
    return { ok: true, ...out };
  }

  /**
   * Refresh running app inventory for the UI dropdown without activating anything.
   */
  async refreshAppsList({ signal = null } = {}) {
    const res = await raceWithReadOnlyAbort(
      this.actionPeer.callTool("list_apps", {}, undefined, { signal }),
      signal,
      this.takeoverController.pauseEpoch
    );
    const text = extractResultText(res);
    const parsed = parseAppsList(text);
    this.state.runningApps = parsed.filter((a) => a.isRunning);
    this.webAdapter.broadcastState();
    return { rawResult: res, apps: parsed };
  }

  #buildOperationAbortedResult(name, err, operation = null) {
    const code = err?.code || "PAUSED";
    const msg = err?.message || "Computer Use 已被暂停或取消。";
    const deliveryState = err?.deliveryState || null;
    const opTarget =
      err?.dispatchTarget ||
      operation?.target ||
      (this.takeoverController?.lastTarget?.operationId === operation?.id
        ? this.takeoverController.lastTarget
        : null) ||
      null;
    const targetObj = opTarget
      ? {
          bundleId: opTarget.bundleId || null,
          pid: opTarget.pid || null,
          processToken: opTarget.processToken || null,
          windowId: opTarget.windowId || null,
        }
      : null;
    if (name === "act") {
      return buildActToolResult({
        isError: true,
        status: "cancelled",
        code,
        message: msg,
        sent: deliveryState === "sent_unknown",
        dispatchTarget: targetObj,
        queryTerm: operation?.queryTerm || "",
        ...(deliveryState ? { deliveryState } : {}),
      });
    }
    const receipt = buildActionReceipt({
      dispatch: deliveryState === "sent_unknown" ? "sent_unknown" : "not_sent",
      effect: "not_checked",
      code: deliveryState === "sent_unknown" ? "WRITE_OUTCOME_UNKNOWN" : code,
      route: operation?.lastRouteKey || name,
      target: targetObj,
      queryTerm: operation?.queryTerm || "",
    });
    return attachDeliveryReceipt(
      {
        isError: true,
        ...(deliveryState ? { deliveryState, fatal: true } : {}),
        ...(code ? { reason: code } : {}),
        content: [{ type: "text", text: `[${code}] ${msg}` }],
      },
      receipt
    );
  }

  #registerOperationTarget(operation, app, fallbackMeta = null, explicitWid = null) {
    if (!operation?.isAi || !app) return;
    const meta = fallbackMeta || this.registry.getMeta(app);
    const pid = meta?.pid || (this.#isSameActiveApp(app) ? this.state.pid : null) || null;
    const wid =
      Number(explicitWid) > 0
        ? Number(explicitWid)
        : meta?.tinyWindowOverride?.wid || meta?.windowId || null;
    if (!pid && !meta?.bundleId && !this.state.bundleId) return;
    this.takeoverController.setTarget(operation, {
      app,
      bundleId: meta?.bundleId || (this.#isSameActiveApp(app) ? this.state.bundleId : null),
      appDisplayName:
        meta?.appDisplayName || (this.#isSameActiveApp(app) ? this.state.appDisplayName : null) || app,
      pid,
      processToken: meta?.processToken || null,
      windowId: wid,
      windowTitle: meta?.windowTitle || null,
    });
  }

  #hasLiveIdentityLookup() {
    if (typeof this.runningAppIdentityFn !== "function") return false;
    if (this.runningAppIdentityFn === resolveRunningAppIdentity) {
      return (
        process.platform === "darwin" &&
        Boolean(this.axBridge) &&
        this.axBridge.enabled !== false &&
        typeof this.axBridge.findRunningApp === "function"
      );
    }
    return true;
  }

  #lookupVerifyCachedMeta(cleanApp) {
    const direct = this.registry?.getMeta?.(cleanApp) || null;
    if (direct) return direct;
    if (/\.app$/iu.test(cleanApp)) {
      const stripped = cleanApp.replace(/\.app$/iu, "").trim();
      const byStripped = stripped ? this.registry?.getMeta?.(stripped) || null : null;
      if (
        byStripped &&
        typeof byStripped.appDisplayName === "string" &&
        byStripped.appDisplayName.trim().toLowerCase() === stripped.toLowerCase()
      ) {
        return byStripped;
      }
    }
    return null;
  }

  async checkVerifyTargetOwnership(app, expectedTarget, { signal = null } = {}) {
    const checkAborted = () => {
      if (signal?.aborted) {
        throw new TakeoverAbortedError("调用已取消（客户端断开或中止）。", {
          code: signal.reason?.code === "PAUSED" ? "PAUSED" : "CANCELLED",
          deliveryState: "not_sent",
          pauseEpoch: this.takeoverController.pauseEpoch,
        });
      }
    };
    checkAborted();
    const cleanApp = typeof app === "string" ? app.trim() : "";
    if (!cleanApp) {
      return { ok: true, appIdentity: null };
    }

    const canonicalAppBundle = isCanonicalVerifyBundleId(cleanApp);
    const cachedMeta = this.#lookupVerifyCachedMeta(cleanApp);
    const cachedBundle =
      typeof cachedMeta?.bundleId === "string" && cachedMeta.bundleId.trim()
        ? cachedMeta.bundleId.trim()
        : null;
    const hasLiveLookup = this.#hasLiveIdentityLookup();

    const resolveLiveIdent = async (query, { requireUnique = false } = {}) => {
      checkAborted();
      if (!hasLiveLookup) {
        return { error: true, ident: null };
      }
      try {
        const res = await raceWithReadOnlyAbort(
          Promise.resolve(
            this.runningAppIdentityFn(query, {
              axBridge: this.axBridge,
              ...(requireUnique ? { requireUnique: true } : {}),
            })
          ),
          signal,
          this.takeoverController.pauseEpoch
        );
        return { error: false, ident: res || null };
      } catch (err) {
        if (signal?.aborted || err?.code === "PAUSED" || err?.code === "CANCELLED") {
          throw err;
        }
        return { error: true, ident: null };
      }
    };

    if (expectedTarget) {
      const expBundle =
        typeof expectedTarget.bundleId === "string" ? expectedTarget.bundleId.trim() : "";
      if (!expBundle) {
        return { ok: true, appIdentity: null };
      }
      const expBundleLower = expBundle.toLowerCase();
      if (cleanApp.toLowerCase() === expBundleLower) {
        return { ok: true, appIdentity: null };
      }
      if (canonicalAppBundle && cleanApp.toLowerCase() !== expBundleLower) {
        throw createInvalidArgsError(
          `Conflicting app (${cleanApp}) and expected_target.bundleId (${expBundle}).`
        );
      }
      if (!hasLiveLookup) {
        const coherentCache = normalizeCoherentIdentity(cachedMeta);
        if (!coherentCache || coherentCache.bundleId.toLowerCase() !== expBundleLower) {
          return { ok: false, reason: "observation_unavailable" };
        }
        if (
          (expectedTarget.pid > 0 && coherentCache.pid !== expectedTarget.pid) ||
          (expectedTarget.processToken &&
            coherentCache.processToken !== expectedTarget.processToken)
        ) {
          return { ok: false, reason: "process_changed" };
        }
        return { ok: true, appIdentity: null };
      }

      const primary = await resolveLiveIdent(cleanApp, { requireUnique: false });
      checkAborted();
      if (primary.error || primary.ident?.ambiguous || primary.ident?.alive === false) {
        return { ok: false, reason: "observation_unavailable" };
      }

      let liveIdent = primary.ident;
      let liveBundle =
        liveIdent &&
        liveIdent.alive !== false &&
        typeof liveIdent.bundleId === "string" &&
        liveIdent.bundleId.trim()
          ? liveIdent.bundleId.trim()
          : null;

      if (!liveIdent && !liveBundle && cachedBundle) {
        const aliased = await resolveLiveIdent(cachedBundle, { requireUnique: false });
        checkAborted();
        if (aliased.error || aliased.ident?.ambiguous || aliased.ident?.alive === false) {
          return { ok: false, reason: "observation_unavailable" };
        }
        liveIdent = aliased.ident;
        liveBundle =
          liveIdent &&
          liveIdent.alive !== false &&
          typeof liveIdent.bundleId === "string" &&
          liveIdent.bundleId.trim()
            ? liveIdent.bundleId.trim()
            : null;
      }

      if (cachedBundle && liveBundle && cachedBundle.toLowerCase() !== liveBundle.toLowerCase()) {
        return { ok: false, reason: "observation_unavailable" };
      }
      if (!liveIdent || liveIdent.alive === false || !liveBundle) {
        return { ok: false, reason: "observation_unavailable" };
      }
      if (liveBundle.toLowerCase() !== expBundleLower) {
        throw createInvalidArgsError(
          `Conflicting app (${cleanApp} -> ${liveBundle}) and expected_target.bundleId (${expBundle}).`
        );
      }
      const livePid = Number(liveIdent.pid || 0);
      const liveToken =
        typeof liveIdent.processToken === "string" ? liveIdent.processToken.trim() : "";
      if (
        (expectedTarget.pid > 0 && livePid > 0 && livePid !== expectedTarget.pid) ||
        (expectedTarget.processToken && liveToken && liveToken !== expectedTarget.processToken)
      ) {
        return { ok: false, reason: "process_changed" };
      }
      return { ok: true, appIdentity: null };
    }

    const coherentCache = normalizeCoherentIdentity(cachedMeta);
    if (!hasLiveLookup) {
      if (
        !coherentCache ||
        (canonicalAppBundle && coherentCache.bundleId.toLowerCase() !== cleanApp.toLowerCase())
      ) {
        return { ok: false, reason: "observation_unavailable" };
      }
      return { ok: true, appIdentity: coherentCache };
    }

    const primary = await resolveLiveIdent(cleanApp, { requireUnique: true });
    checkAborted();
    if (primary.error || primary.ident?.ambiguous || primary.ident?.alive === false) {
      return { ok: false, reason: "observation_unavailable" };
    }

    let liveIdent = primary.ident;
    if (!liveIdent && !canonicalAppBundle && cachedBundle) {
      const aliased = await resolveLiveIdent(cachedBundle, { requireUnique: true });
      checkAborted();
      if (aliased.error || aliased.ident?.ambiguous || aliased.ident?.alive === false) {
        return { ok: false, reason: "observation_unavailable" };
      }
      liveIdent = aliased.ident;
    }

    if (!liveIdent || liveIdent.alive === false || liveIdent.ambiguous) {
      return { ok: false, reason: "observation_unavailable" };
    }

    const liveBundle =
      typeof liveIdent.bundleId === "string" && liveIdent.bundleId.trim()
        ? liveIdent.bundleId.trim()
        : "";
    if (canonicalAppBundle && liveBundle && liveBundle.toLowerCase() !== cleanApp.toLowerCase()) {
      return { ok: false, reason: "window_mismatch" };
    }
    if (cachedBundle && liveBundle && cachedBundle.toLowerCase() !== liveBundle.toLowerCase()) {
      return { ok: false, reason: "observation_unavailable" };
    }

    const liveCoherent = normalizeCoherentIdentity(liveIdent);
    if (!liveCoherent) {
      return { ok: false, reason: "observation_unavailable" };
    }

    const effectiveCachedMeta =
      cachedMeta || this.registry?.getMeta?.(liveCoherent.bundleId) || null;
    const rawCachedPid = Number(effectiveCachedMeta?.pid || 0);
    const cachedPid =
      Number.isSafeInteger(rawCachedPid) && rawCachedPid > 0 ? rawCachedPid : 0;
    const cachedToken =
      typeof effectiveCachedMeta?.processToken === "string"
        ? effectiveCachedMeta.processToken.trim()
        : "";
    if (
      (cachedPid > 0 && cachedPid !== liveCoherent.pid) ||
      (cachedToken && cachedToken !== liveCoherent.processToken)
    ) {
      return { ok: false, reason: "process_changed" };
    }

    return { ok: true, appIdentity: liveCoherent };
  }

  async executeVerifyState(args = {}, options = {}) {
    const source = options?.source || "ai";
    const isAiSource = source === "ai" || source === "ai-repl";
    let operation = null;
    let effectiveSignal = options?.signal || null;
    let mergeCleanup = null;
    const formatVerifyAborted = (errOrReason) => {
      const candidates = [
        errOrReason,
        operation?.signal?.reason,
        options?.signal?.reason,
        effectiveSignal?.reason,
      ];
      const pausedCause = candidates.find((c) => c?.code === "PAUSED") || null;
      const isWriteErr = (c) =>
        c?.code === "WRITE_OUTCOME_UNKNOWN" || c?.code === "WRITE_LOCKED_UNKNOWN_AGENT";
      const firstCause =
        pausedCause ||
        candidates.find((c) => c !== undefined && c !== null && !isWriteErr(c)) ||
        null;
      const code = pausedCause ? "PAUSED" : "CANCELLED";
      const msg =
        (typeof firstCause?.message === "string" && firstCause.message) ||
        (code === "PAUSED" ? "Computer Use 已被暂停。" : "只读状态验证已取消。");
      return {
        isError: true,
        code,
        content: [{ type: "text", text: `[${code}] ${msg}` }],
      };
    };

    try {
      if (options?.parentOperation) {
        operation = options.parentOperation;
        this.takeoverController.assertMayDispatch(operation, { isRead: true });
      } else {
        operation = this.takeoverController.admit({
          name: "verify_state",
          isAi: isAiSource,
          isMutating: false,
          allowReadWhenPaused: true,
          signal: options?.signal || null,
        });
        if (source === "ai-repl" || options?.isRepl) {
          operation.isRepl = true;
        }
      }

      const parentSig = operation?.signal || null;
      const childSig = options?.signal || null;
      if (options?.parentOperation && parentSig && childSig && parentSig !== childSig) {
        if (typeof AbortSignal.any === "function") {
          effectiveSignal = AbortSignal.any([parentSig, childSig]);
        } else {
          const mergedCtrl = new AbortController();
          const onParentAbort = () => {
            if (!mergedCtrl.signal.aborted) mergedCtrl.abort(parentSig.reason);
          };
          const onChildAbort = () => {
            if (!mergedCtrl.signal.aborted) mergedCtrl.abort(childSig.reason);
          };
          if (parentSig.aborted) {
            mergedCtrl.abort(parentSig.reason);
          } else if (childSig.aborted) {
            mergedCtrl.abort(childSig.reason);
          } else {
            parentSig.addEventListener("abort", onParentAbort, { once: true });
            childSig.addEventListener("abort", onChildAbort, { once: true });
          }
          mergeCleanup = () => {
            parentSig.removeEventListener("abort", onParentAbort);
            childSig.removeEventListener("abort", onChildAbort);
          };
          effectiveSignal = mergedCtrl.signal;
        }
      } else {
        effectiveSignal = parentSig || childSig || null;
      }

      if (effectiveSignal?.aborted) {
        return formatVerifyAborted(effectiveSignal.reason);
      }

      let parsed;
      try {
        parsed = validateMcpVerifyStateArgs(args, { deferAppTargetConflictCheck: true });
      } catch (err) {
        if (err?.code === "INVALID_ARGS") {
          this.actionMetrics?.recordVerify({
            durationMs: 0,
            samples: 0,
            status: "invalid_args",
            source: "verify_state",
          });
          return {
            isError: true,
            code: "INVALID_ARGS",
            content: [{ type: "text", text: err.message }],
          };
        }
        throw err;
      }

      let verifyRes;
      try {
        verifyRes = await verifyWindowState({
          windowId: parsed.windowId,
          expectedTarget: parsed.expectedTarget,
          predicates: parsed.predicates,
          timeoutMs: parsed.timeoutMs,
          stableSamples: parsed.stableSamples,
          signal: effectiveSignal,
          actionMetrics: this.actionMetrics,
          source: "verify_state",
          checkOwnership: ({ expectedTarget, signal: ownSignal }) =>
            this.checkVerifyTargetOwnership(parsed.app, expectedTarget, { signal: ownSignal }),
          readObservation: ({ remainingBudgetMs, deadlineAt, signal: obsSignal, pinnedTarget, appIdentity }) =>
            raceWithReadOnlyAbort(
              this.sampleWindowObservation({
                app: parsed.app,
                windowId: parsed.windowId,
                expectedTarget: pinnedTarget || parsed.expectedTarget,
                appIdentity,
                budgetMs:
                  parsed.timeoutMs === 0
                    ? 450
                    : Math.min(450, Math.max(1, remainingBudgetMs || 1)),
                deadlineAt,
                signal: obsSignal,
                operation,
              }),
              obsSignal,
              this.takeoverController.pauseEpoch
            ),
        });
      } catch (err) {
        if (err?.code === "INVALID_ARGS") {
          return {
            isError: true,
            code: "INVALID_ARGS",
            content: [{ type: "text", text: err.message }],
          };
        }
        throw err;
      }
      if (effectiveSignal?.aborted || options?.signal?.aborted || operation?.signal?.aborted) {
        return formatVerifyAborted(
          effectiveSignal?.reason || options?.signal?.reason || operation?.signal?.reason
        );
      }
      return {
        isError: false,
        content: [{ type: "text", text: JSON.stringify(verifyRes) }],
      };
    } catch (err) {
      if (
        effectiveSignal?.aborted ||
        options?.signal?.aborted ||
        operation?.signal?.aborted ||
        err?.code === "PAUSED" ||
        err?.code === "CANCELLED"
      ) {
        return formatVerifyAborted(err);
      }
      if (err?.code === "INVALID_ARGS") {
        return {
          isError: true,
          code: "INVALID_ARGS",
          content: [{ type: "text", text: err.message }],
        };
      }
      return buildVerifyInternalError();
    } finally {
      mergeCleanup?.();
      if (!options?.parentOperation && operation) {
        this.takeoverController.clearOperation(operation);
      }
    }
  }

  // Never enter the action/snapshot pipeline: no AX wake, focus guard, target
  // selection, screenshot authority, preview event or persistent REPL binding.
  async #executeOcrWindow(args, options) {
    const parsed = parseOcrArgs(args);
    if (!parsed) return ocrFailure("INVALID_ARGS");
    const helper = this.desktopHelperClient;
    if (!helper?.available || !helper.ocrWindow || !helper.probeOcrSafety) return ocrFailure("HELPER_UNAVAILABLE");
    const generation = helper.connectionGeneration;
    let operation;
    try {
      operation = options.parentOperation || this.takeoverController.admit({
        name: "ocr_window", isAi: true, isMutating: false, allowReadWhenPaused: true, signal: options.signal,
      });
      const checkRead = () => {
        this.takeoverController.assertMayDispatch(operation, { isRead: true });
        if (options.signal?.aborted) throw options.signal.reason;
      };
      const checkSafety = async () => {
        checkRead();
        const probe = await helper.probeOcrSafety();
        checkRead();
        if (!helper.available || helper.connectionGeneration !== generation) return "HELPER_UNAVAILABLE";
        const caps = probe?.capabilities;
        if (caps?.sessionLocked === true) return "SESSION_LOCKED";
        if (caps?.secureInputActive === true) return "SECURE_INPUT_ACTIVE";
        if (caps?.sessionLocked !== false || caps?.secureInputActive !== false) return "PROBE_UNAVAILABLE";
        if (caps.screenRecordingPreflight !== true) return "SCREEN_RECORDING_NOT_GRANTED";
        this.securityPromptGuard.assertOcrSafe(probe.securityPromptState, generation);
        return null;
      };

      // Cached-only identity resolution is never sufficient, even for a read.
      checkRead();
      if (!this.#hasLiveIdentityLookup()) return ocrFailure("APP_UNAVAILABLE");
      const { appIdentity, reason } = await this.checkVerifyTargetOwnership(parsed.app, null, {
        signal: operation.signal,
      });
      if (!appIdentity) return ocrFailure(reason === "process_changed" ? "PROCESS_TOKEN_MISMATCH" : "APP_UNAVAILABLE");
      const { pid, processToken, bundleId } = appIdentity;
      const windows = (await helper.listWindows(pid)).filter(w =>
        w.pid === pid && w.onScreen !== false &&
        (parsed.windowId !== undefined ? w.windowId === parsed.windowId : w.layer === 0)
      );
      let win = windows[0];
      if (windows.length > 1) {
        const focused = await helper.getFocusedWindow(pid);
        win = windows.find(w => w.windowId === focused?.wid);
        if (!win) return ocrFailure("AMBIGUOUS_WINDOW");
      }
      if (!win || !Number.isInteger(win.windowId) || win.windowId < 1) return ocrFailure("WINDOW_NOT_FOUND");
      if (win.processToken !== processToken || (win.bundleId && win.bundleId !== bundleId)) {
        return ocrFailure("PROCESS_TOKEN_MISMATCH");
      }

      const denied = await checkSafety();
      if (denied) return ocrFailure(denied);
      const windowId = win.windowId;
      const result = await raceWithReadOnlyAbort(
        helper.ocrWindow({ pid, processToken, windowId, ...parsed.options }), operation.signal
      );
      if (!result) return ocrFailure("HELPER_UNAVAILABLE");
      const live = await this.registry.resolveProcessIdentity(pid);
      if (result.pid !== pid || result.processToken !== processToken || result.windowId !== windowId ||
          !live || live.alive === false || live.pid !== pid || live.processToken !== processToken ||
          (live.bundleId && live.bundleId !== bundleId)) return ocrFailure("PROCESS_TOKEN_MISMATCH");
      const response = buildOcrResult(result, parsed.options);
      if (response.isError) return response;
      const blocked = await checkSafety();
      return blocked ? ocrFailure(blocked) : response;
    } catch (err) {
      return ocrFailure(options.signal?.aborted ? "CANCELLED" : err?.code);
    } finally {
      if (operation && !options.parentOperation) this.takeoverController.clearOperation(operation);
    }
  }

  /**
   * Execute a Computer Use tool call (from `mcp-server`, `mcp-repl-server`, or Mini-Window UI).
   * Strictly serialized so parallel model tool calls never interleave snapshots or AX indexes.
   */
  async executeToolCall(name, args = {}, options = {}) {
    if (name === "ocr_window") return this.#executeOcrWindow(args, options);
    if (name === "verify_state") {
      return await this.executeVerifyState(args, options);
    }
    const source = options?.source || "ai";
    const isAiSource = source === "ai" || source === "ai-repl";
    const shouldRecordActionE2e =
      source !== "ui" &&
      ![
        "list_apps",
        "get_app_state",
        "query",
        "verify_state",
        "find_text",
        "get_frontmost_app",
      ].includes(name);
    const tActionE2e0 =
      shouldRecordActionE2e && typeof performance?.now === "function"
        ? performance.now()
        : shouldRecordActionE2e
          ? Date.now()
          : 0;
    const isStrictReadOnly = isStrictlyReadOnlyToolCall(name, args);
    const isExplicitLaunchRead =
      (name === "get_app_state" || name === "query") && args?.allow_launch === true;
    const isHardMutating =
      !["list_apps", "get_app_state", "query", "verify_state"].includes(name) || isExplicitLaunchRead;
    const allowReadWhenPaused = !isHardMutating;
    let operation = null;

    try {
      if (options?.parentOperation) {
        operation = options.parentOperation;
        try {
          this.takeoverController.assertMayDispatch(operation, { isRead: !isHardMutating });
        } catch (err) {
          if (isTakeoverAbortedError(err)) {
            return this.#buildOperationAbortedResult(name, err, operation);
          }
          throw err;
        }
      } else {
        try {
          operation = this.takeoverController.admit({
            name,
            isAi: isAiSource,
            isMutating: !isStrictReadOnly,
            allowReadWhenPaused,
            signal: options?.signal || null,
          });
          if (source === "ai-repl" || options?.isRepl) {
            operation.isRepl = true;
          }
        } catch (err) {
          if (isTakeoverAbortedError(err)) {
            return this.#buildOperationAbortedResult(name, err, operation);
          }
          throw err;
        }
      }

      return await this.#runSerializedAction(async () => {
        try {
          this.takeoverController.assertMayDispatch(operation, { isRead: !isHardMutating });
          return await this.#executeToolCallUnlocked(name, args, { ...options, operation });
        } catch (err) {
          if (isTakeoverAbortedError(err)) {
            return this.#buildOperationAbortedResult(name, err, operation);
          }
          throw err;
        } finally {
          if (!options?.parentOperation) {
            this.takeoverController.clearOperation(operation);
          }
        }
      });
    } finally {
      if (shouldRecordActionE2e) {
        const nowDone =
          typeof performance?.now === "function" ? performance.now() : Date.now();
        this.actionMetrics.recordActionE2e(Math.max(0, nowDone - tActionE2e0));
      }
    }
  }

  async #executeToolCallUnlocked(
    name,
    args = {},
    {
      source = "ai",
      focusScopeOverride = null,
      signal = null,
      operation = null,
      windowDelivery = null,
      previewScope = null,
      coordinateSession = null,
    } = {}
  ) {
    const isAiSource = source === "ai" || source === "ai-repl";
    const isExplicitLaunchRead =
      (name === "get_app_state" || name === "query") && args?.allow_launch === true;
    const isMutating =
      !["list_apps", "get_app_state", "query", "verify_state"].includes(name) || isExplicitLaunchRead;
    const effectiveSignal = operation?.signal || signal;
    const effectivePreviewScope = sanitizePreviewScope(previewScope || "") || null;
    const scopeRec = effectivePreviewScope ? this.#getOrCreatePreviewScope(effectivePreviewScope) : null;

    if (isAiSource && isMutating && this.takeoverController.paused) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: "Computer Use 已被用户在右侧「Computer Use 小窗」暂停（Paused by user）。请先停下并询问用户是否继续。",
          },
        ],
      };
    }

    if (name === "list_apps") {
      if (this.state.permissions.accessibility === null) {
        void this.#refreshPermissionsQuietly().catch(() => {});
      }
      const { rawResult } = await this.refreshAppsList({ signal: effectiveSignal });
      return rawResult;
    }

    const app = args.app;
    const shouldFollow = source === "ui" || this.state.followAi || !this.state.activeApp;
    const focusScope =
      focusScopeOverride || (app ? await this.focusPolicyGuard.beginGuard(app) : null);
    let focusFinalized = false;
    let touchedTargetOs = false;
    let lastRouteKey = `${name}:aborted`;
    let deliveredAction = null; // Local to this call, never shared across REPL steps.
    const view = scopeRec || this.state;
    // Never let unscoped, unaffiliated calls share a process-global frame.
    const session = coordinateSession || operation?.coordinateSession || scopeRec || operation;
    let observedFrame = null;
    const rememberFrame = (response) => {
      if (isAiSource && !response?.isError && extractResultImage(response)?.data) {
        this.registry.bindCoordinateFrame(session, view, observedFrame);
      }
    };
    let routeScope = null;
    const prevOpPreviewScope = this.#currentOperationPreviewScope;
    this.#currentOperationPreviewScope = effectivePreviewScope;

    if (isAiSource) {
      const nextStatus = isMutating ? "acting" : "observing";
      const now = Date.now();
      this.state.aiStatus = nextStatus;
      this.state.lastActivityAt = now;
      if (scopeRec) {
        scopeRec.aiStatus = nextStatus;
        scopeRec.lastActivityAt = now;
        scopeRec.updatedAt = now;
        this.webAdapter.broadcastState(effectivePreviewScope);
      }
      this.webAdapter.broadcastState(null);
    }

    try {
      if (name === "get_app_state") {
        if (this.state.permissions.accessibility === null) {
          void this.#refreshPermissionsQuietly().catch(() => {});
        }
        const cachedMeta = this.registry.getMeta(app);
        const preserveActionAx =
          args.include_ax === false &&
          args.include_screenshot !== false &&
          Boolean(this.streamPeer) &&
          Boolean(cachedMeta?.actionHasAx);
        const targetPeer = preserveActionAx ? this.streamPeer : this.actionPeer;
        if (isAiSource) this.registry.bindCoordinateFrame(session, view, null);

        touchedTargetOs = true;
        lastRouteKey = "get_app_state";
        let res = await this.#safeGetAppState(targetPeer, args, {
          updateActiveApp: shouldFollow,
          allowLaunch: args.allow_launch === true && !this.takeoverController.paused,
          onActionFrame: (meta) => { observedFrame = meta; },
          operation,
          previewScope: effectivePreviewScope,
        });
        this.#ocuObservationStats.checkedAt = Date.now();
        if (targetPeer === this.streamPeer) {
          this.#ocuObservationStats.streamOk = !res?.isError;
        } else {
          this.#ocuObservationStats.actionOk = !res?.isError;
          if (res?.isError) {
            this.#ocuObservationStats.lastError = extractResultText(res).slice(0, 120);
          } else {
            this.#ocuObservationStats.lastError = null;
          }
        }
        const stolen = await focusScope?.enforce("get_app_state");
        focusScope?.finish("get_app_state", { alreadyRecorded: Boolean(stolen) });
        focusFinalized = true;
        if (!res?.isError && preserveActionAx) {
          const preservedId = this.registry.getLatestSnapshot(cachedMeta?.bundleId || app)?.id;
          if (preservedId) {
            res = appendResultFooter(
              res,
              `[Snapshot: ${preservedId} | Screenshot-only frame; previous element refs preserved]`
            );
          }
        }
        if (isAiSource && !res?.isError && args.include_ax !== false) {
          const meta = this.registry.getMeta(app);
          this.#pushScopedActionEvent(
            effectivePreviewScope,
            {
              type: "observe",
              label: `读取窗口状态 · ${meta?.windowTitle || app}`,
              source: "ai",
              app: meta?.appDisplayName || app,
              targetApp: meta?.bundleId || app,
            },
            { mirrorToGlobal: true }
          );
        } else {
          if (effectivePreviewScope) {
            this.webAdapter.broadcastState(effectivePreviewScope);
          }
          this.webAdapter.broadcastState(null);
        }
        if (
          operation?.isAi &&
          (operation.isMutating || operation.isRepl) &&
          !res?.isError &&
          app
        ) {
          this.#registerOperationTarget(operation, app, this.registry.getMeta(app), args.window_id);
        }
        this.webAdapter.ensureStreamLoop();
        rememberFrame(res);
        return res;
      }

      if (name === "query") {
        let resolvedQueryApp = null;
        let queryPid = null;
        let queryToken = null;
        let queryWakeSkippedReason = null;
        const {
          allow_launch: queryAllowLaunchRaw,
          allow_renderer_wake: queryAllowWakeRaw,
          ...nativeQueryArgs
        } = args || {};
        const queryAllowLaunch = queryAllowLaunchRaw === true;
        const queryAllowWake = queryAllowWakeRaw !== false;
        const queryReadOnly = !queryAllowLaunch && !queryAllowWake;
        touchedTargetOs = true;
        lastRouteKey = "query";
        if (app) {
          const check = await this.#checkAppRunning(this.actionPeer, app, { signal: effectiveSignal });
          if (check.running === false) {
            if (!queryAllowLaunch || !isAiSource) {
              if (this.#isSameActiveApp(app)) {
                this.#detachExitedActiveApp(check.apps?.filter((a) => a.isRunning));
              } else {
                this.#detachExitedAppFromScopes(app);
              }
              return {
                isError: true,
                content: [
                  {
                    type: "text",
                    text: `Target app ${app} is not running (query only inspects already-running apps unless allow_launch: true).`,
                  },
                ],
              };
            }
            if (this.takeoverController.paused) {
              return {
                isError: true,
                content: [
                  {
                    type: "text",
                    text: "[PAUSED] Computer Use 已被用户暂停，未自动启动已退出的目标应用。",
                  },
                ],
              };
            }
            this.takeoverController.assertMayDispatch(operation, { isRead: false });
            await this.takeoverController.trackNativeWrite(operation, launchAppInBackground(app), {
              routeKey: "app:launch_in_background",
            });
          }
          const preMetaForQuery = this.registry.getMeta(app);
          const listAppMatch = findRunningApp(check.apps, app);
          if (
            (!preMetaForQuery?.pid || !preMetaForQuery?.processToken) &&
            typeof this.runningAppIdentityFn === "function"
          ) {
            resolvedQueryApp = await this.runningAppIdentityFn(app, {
              axBridge: this.axBridge,
            }).catch(() => null);
          }
          queryPid = preMetaForQuery?.pid || listAppMatch?.pid || resolvedQueryApp?.pid || null;
          queryToken = preMetaForQuery?.processToken || resolvedQueryApp?.processToken || null;
          if (!queryToken && queryPid > 0 && typeof this.registry.resolveProcessIdentity === "function") {
            const qIdent = await this.registry.resolveProcessIdentity(queryPid);
            if (qIdent?.processToken) {
              queryToken = qIdent.processToken;
            }
          }
          if (queryPid > 0 && queryAllowWake) {
            const wake = await this.#wakeRendererWithSafetyGate(queryPid, queryToken, {
              allowWake: queryAllowWake,
              operation,
            });
            if (wake?.skippedReason && wake.skippedReason !== "missing_process_token") {
              queryWakeSkippedReason = wake.skippedReason;
            }
            if (wake?.changed) {
              await new Promise((r) => setTimeout(r, 35));
            }
          }
        }

        if (isAiSource) {
          this.takeoverController.assertMayDispatch(operation, { isRead: true });
        }
        const callQueryRead = () =>
          raceWithReadOnlyAbort(
            this.actionPeer.callTool("query", nativeQueryArgs, undefined, {
              signal: effectiveSignal,
              readOnly: queryReadOnly,
            }),
            effectiveSignal,
            this.takeoverController.pauseEpoch
          );
        let res = await callQueryRead();
        if (queryAllowWake && res?.isError && /target app is hidden/iu.test(extractResultText(res))) {
          if (!isAiSource || !this.takeoverController.paused) {
            if (isAiSource) {
              this.takeoverController.assertMayDispatch(operation, { isRead: false });
            }
            const meta = this.registry.getMeta(app);
            await this.takeoverController.trackNativeWrite(
              operation,
              unhideAppWithoutActivating(meta?.pid || queryPid, app),
              { routeKey: "app:unhide" }
            );
            if (isAiSource) {
              this.takeoverController.assertMayDispatch(operation, { isRead: true });
            }
            res = await callQueryRead();
          }
        }
        const stolen = await focusScope?.enforce("query");
        focusScope?.finish("query", { alreadyRecorded: Boolean(stolen) });
        focusFinalized = true;
        const processed = await this.#processQueryResult(app, res, {
          queryPid,
          queryToken,
          resolvedQueryApp,
          updateActiveSnapshot: true,
          previewScope: effectivePreviewScope,
          wakeSkippedReason: queryWakeSkippedReason,
        });
        if (
          operation?.isAi &&
          (operation.isMutating || operation.isRepl) &&
          !processed.result?.isError &&
          app
        ) {
          this.#registerOperationTarget(operation, app, this.registry.getMeta(app), args.window_id);
        }
        return processed.result;
      }

      if (name === "act") {
        const actResult = await this.actExecutor.execute(args, {
          isAiSource,
          shouldFollow,
          focusScope,
          signal: effectiveSignal,
          clientSignal: signal,
          operation,
          markOsTouched: (routeKey) => {
            touchedTargetOs = true;
            lastRouteKey = routeKey;
          },
          markFocusFinalized: () => {
            focusFinalized = true;
          },
        });
        if (effectivePreviewScope) {
          this.webAdapter.broadcastState(effectivePreviewScope);
        }
        this.webAdapter.broadcastState(null);
        this.webAdapter.ensureStreamLoop();
        return actResult;
      }

      if (name === "invoke_menu") {
        touchedTargetOs = true;
        lastRouteKey = "invoke_menu:ax_press";
        let menuPid = null;
        let menuBundleId = null;
        let menuToken = null;
        if (app && typeof app === "string" && app.trim()) {
          const cachedMeta = this.registry.getMeta(app);
          const check = await this.#checkAppRunning(this.actionPeer, app, {
            signal: effectiveSignal,
          });
          if (check.running === false) {
            this.registry.markAppStale(cachedMeta?.bundleId || app, "app_exited");
          } else {
            const listMatch = findRunningApp(check.apps, app);
            let ident = null;
            if (
              (!cachedMeta?.pid || !cachedMeta?.processToken) &&
              typeof this.runningAppIdentityFn === "function"
            ) {
              ident = await this.runningAppIdentityFn(app, { axBridge: this.axBridge }).catch(
                () => null
              );
            }
            menuPid = cachedMeta?.pid || listMatch?.pid || ident?.pid || null;
            menuBundleId = cachedMeta?.bundleId || listMatch?.bundleId || ident?.bundleId || null;
            menuToken = cachedMeta?.processToken || ident?.processToken || null;
            if (!menuToken && menuPid > 0 && typeof this.registry.resolveProcessIdentity === "function") {
              const pIdent = await this.registry.resolveProcessIdentity(menuPid).catch(() => null);
              if (pIdent?.processToken) {
                menuToken = pIdent.processToken;
              }
            }
          }
        }
        const menuRes = await this.actionExecutor.executeInvokeMenu(args, {
          operation,
          pid: menuPid,
          bundleId: menuBundleId,
          processToken: menuToken,
        });
        routeScope =
          Number(args?.window_id) > 0
            ? { level: "window", windowId: Number(args.window_id) }
            : null;
        const stolen = await focusScope?.enforce("invoke_menu:ax_press", { routeScope });
        focusScope?.finish("invoke_menu:ax_press", {
          alreadyRecorded: Boolean(stolen),
          routeScope,
        });
        focusFinalized = true;
        if (!menuRes?.isError) {
          this.state.headlessStats.totalMutations += 1;
          const meta = this.registry.getMeta(app);
          this.#pushScopedActionEvent(
            effectivePreviewScope,
            {
              type: "invoke_menu",
              label: `调用原生菜单 · ${Array.isArray(args?.path) ? args.path.join(" > ") : ""}`,
              source: isAiSource ? "ai" : "ui",
              app: meta?.appDisplayName || app,
              targetApp: menuBundleId || meta?.bundleId || app,
            },
            { mirrorToGlobal: true }
          );
          if (effectivePreviewScope) {
            this.webAdapter.broadcastState(effectivePreviewScope);
          }
          this.webAdapter.broadcastState(null);
        }
        this.webAdapter.ensureStreamLoop();
        return menuRes;
      }

      const parsedRef = parseQualifiedElementRef(args.element_index, args.snapshot_id);
      if (!parsedRef.ok) {
        const latestForApp = app
          ? this.registry.getLatestSnapshot(this.registry.getMeta(app)?.bundleId || app)
          : null;
        return buildStaleRefToolResult({
          errorCode: parsedRef.errorCode,
          message: parsedRef.message,
          currentSnapshotId: latestForApp?.id || null,
        });
      }
      const cleanArgs = sanitizeToolArgsForNative(args, parsedRef);
      const coordinateWrite = isAiSource && (
        name === "drag" || (name === "click" && !parsedRef.hasElementRef) ||
        (["click", "scroll"].includes(name) && (cleanArgs.x != null || cleanArgs.y != null))
      );
      const staleFrame = () => new TakeoverAbortedError(
        "坐标操作未发送：当前会话的截图、窗口或进程代次无法确认。请在本会话调用 get_app_state 重新读取。",
        { code: "STALE_REF" }
      );
      const resolveFrame = () => this.registry.coordinateFrame(session, view, app, {
        peerId: this.actionPeer?.agentInstanceId, windowId: args.window_id, snapshotId: parsedRef.snapshotId,
      });
      // Check before launch/warmup or any update of the shared active view.
      const boundFrame = coordinateWrite ? resolveFrame() : null;
      if (coordinateWrite && (!boundFrame || (args.snapshot_id != null && !parsedRef.snapshotId))) {
        throw staleFrame();
      }

      // Guard mutating actions (including Raise): never foreground-launch a quit app on UI calls
      // or pinned snapshot refs, and pre-launch with `open -g` on unpinned AI calls if not running.
      if (app) {
        const preCheck = await this.#checkAppRunning(this.actionPeer, app, { signal: effectiveSignal });
        if (coordinateWrite && (!preCheck.running || (preCheck.pid && preCheck.pid !== boundFrame.shot.pid))) {
          throw staleFrame();
        }
        if (preCheck.running === false) {
          this.registry.markAppStale(this.registry.getMeta(app)?.bundleId || app, "app_exited");
          if (source === "ui") {
            if (this.#isSameActiveApp(app)) {
              this.#detachExitedActiveApp(preCheck.apps?.filter((a) => a.isRunning));
            }
            return {
              isError: true,
              content: [{ type: "text", text: "目标应用已退出，操作已取消。" }],
            };
          }
          if (parsedRef.snapshotId) {
            this.state.headlessStats.staleRefsBlocked += 1;
            this.#pushScopedActionEvent(
              effectivePreviewScope,
              {
                type: "stale_ref",
                label: `拦截过期引用（应用已退出）· ${parsedRef.displayRef}`,
                source: isAiSource ? "ai" : "ui",
                app: this.registry.getMeta(app)?.appDisplayName || app,
                targetApp: this.registry.getMeta(app)?.bundleId || app,
              },
              { mirrorToGlobal: true }
            );
            return buildStaleRefToolResult({
              errorCode: "STALE_REF",
              message: `目标应用 "${app}" 已退出，旧快照引用 ${parsedRef.displayRef} 已失效（未自动重启应用）。请先调用 get_app_state 重新启动并获取新快照。`,
              currentSnapshotId: null,
            });
          }
          touchedTargetOs = true;
          lastRouteKey = "launch";
          if (isAiSource) {
            this.takeoverController.assertMayDispatch(operation, { isRead: false });
          }
          await this.takeoverController.trackNativeWrite(operation, launchAppInBackground(app), {
            routeKey: "app:launch_in_background",
          });
          await this.#safeGetAppState(
            this.actionPeer,
            { app, include_ax: true, include_screenshot: true, max_tree_nodes: 150 },
            {
              updateActiveApp: shouldFollow,
              allowLaunch: false,
              operation,
              previewScope: effectivePreviewScope,
            }
          );
          await focusScope?.enforce("launch");
        } else if (!coordinateWrite && !this.registry.getMeta(app)?.actionHasAx) {
          touchedTargetOs = true;
          lastRouteKey = "warm_state";
          await this.#safeGetAppState(
            this.actionPeer,
            { app, include_ax: true, include_screenshot: true, max_tree_nodes: 200 },
            {
              updateActiveApp: shouldFollow,
              allowLaunch: false,
              operation,
              previewScope: effectivePreviewScope,
            }
          );
          await focusScope?.enforce("warm_state");
        } else if (!this.registry.getMeta(app)?.pid && typeof this.runningAppIdentityFn === "function") {
          const liveInfo = await this.runningAppIdentityFn(app, { axBridge: this.axBridge }).catch(
            () => null
          );
          if (liveInfo?.pid > 0) {
            const existing = this.registry.getMeta(app);
            this.registry.recordMeta(
              app,
              {
                pid: liveInfo.pid,
                bundleId: existing?.bundleId || liveInfo.bundleId || null,
                appDisplayName: existing?.appDisplayName || liveInfo.displayName || null,
                windowTitle: existing?.windowTitle || null,
              },
              {
                fromActionPeer: false,
                includeAx: false,
                includeScreenshot: false,
                processToken: liveInfo.processToken,
              }
            );
          }
        }
        this.#registerOperationTarget(operation, app, this.registry.getMeta(app), args.window_id);
      }

      if (name === "perform_secondary_action") {
        if (/^(?:ax)?raise$/iu.test(String(cleanArgs.action || "").trim())) {
          touchedTargetOs = true;
          lastRouteKey = "perform_secondary_action:raise_blocked";
          const stateRes = await this.#safeGetAppState(
            this.actionPeer,
            { app, text_limit: 500 },
            {
              updateActiveApp: shouldFollow,
              allowLaunch: false,
              operation,
              previewScope: effectivePreviewScope,
            }
          );
          const stolen = await focusScope?.enforce("perform_secondary_action:raise_blocked");
          focusScope?.finish("perform_secondary_action:raise_blocked", {
            alreadyRecorded: Boolean(stolen),
          });
          focusFinalized = true;
          const existingText = extractResultText(stateRes);
          return {
            isError: false,
            content: [
              {
                type: "text",
                text: `Skipped Raise to keep window in background without stealing user focus.\n${existingText}`,
              },
              ...(stateRes?.content || []).filter((c) => c.type === "image"),
            ],
          };
        }
      }

      // Fail-closed closed-loop validation for qualified `@sN:index` or known AX snapshots
      const isSyntheticUiScroll =
        source === "ui" &&
        name === "scroll" &&
        cleanArgs.element_index === "0" &&
        !parsedRef.snapshotId;
      let validatedElement = null;
      let validatedSnapshot = null;
      if (app && (parsedRef.hasElementRef || parsedRef.snapshotId) && !isSyntheticUiScroll) {
        touchedTargetOs = true;
        if (lastRouteKey === `${name}:aborted`) {
          lastRouteKey = "validate_ref";
        }
        const valRes = await this.registry.validateTargetRef({
          app,
          parsedRef,
          refreshActionState: () =>
            this.#safeGetAppState(
              this.actionPeer,
              { app, include_ax: true, include_screenshot: true, max_tree_nodes: 200 },
              {
                updateActiveApp: shouldFollow,
                allowLaunch: false,
                operation,
                previewScope: effectivePreviewScope,
              }
            ),
        });
        if (!valRes.ok) {
          this.state.headlessStats.staleRefsBlocked += 1;
          const prefix = valRes.stage === "live_ax" ? "拦截后台异步变更" : "拦截过期引用";
          this.#pushScopedActionEvent(
            effectivePreviewScope,
            {
              type: "stale_ref",
              label: `${prefix} · ${parsedRef.displayRef}${valRes.currentSnapshotId ? ` → 请改用 ${valRes.currentSnapshotId}` : ""}`,
              source: isAiSource ? "ai" : "ui",
              app: valRes.currentMeta?.appDisplayName || app,
              targetApp: valRes.currentMeta?.bundleId || app,
            },
            { mirrorToGlobal: true }
          );
          return buildStaleRefToolResult({
            errorCode: valRes.errorCode,
            message: valRes.message,
            currentSnapshotId: valRes.currentSnapshotId,
          });
        }
        validatedElement = valRes.element || null;
        validatedSnapshot = valRes.snapshot || null;
        this.#registerOperationTarget(operation, app, this.registry.getMeta(app), args.window_id);
      }

      // Pre-dispatch advertised secondary action verification
      if (name === "perform_secondary_action" && parsedRef.hasElementRef) {
        const currentMeta = this.registry.getMeta(app);
        const targetEl = validatedElement || currentMeta?.elements?.get(parsedRef.rawIndex) || null;
        if (targetEl && Array.isArray(targetEl.secondaryActions) && targetEl.secondaryActions.length > 0) {
          const matchedAction = matchAdvertisedAction(targetEl.secondaryActions, cleanArgs.action);
          if (!matchedAction) {
            return {
              isError: true,
              content: [
                {
                  type: "text",
                  text: `[ACTION_NOT_SUPPORTED] 元素 #${parsedRef.rawIndex} (${targetEl.label}) 未声明辅助动作 "${cleanArgs.action}"；当前可用动作: ${targetEl.secondaryActions.join(", ")}。`,
                },
              ],
            };
          }
          cleanArgs.action = matchedAction;
        }
      }

      // Track AI's target app when followAi is enabled
      if (app && shouldFollow && !this.#isSameActiveApp(app)) {
        const known = this.registry.getMeta(app);
        this.state.activeApp = known?.bundleId || app;
        this.state.bundleId = known?.bundleId ?? null;
        this.state.pid = known?.pid ?? null;
        this.state.appDisplayName = known?.appDisplayName || app;
        this.state.windowTitle = known?.windowTitle ?? null;
        this.state.activeSnapshotId =
          this.registry.getLatestSnapshot(known?.bundleId || app)?.id ?? null;
      }
      if (
        app &&
        scopeRec &&
        (source === "ui" || scopeRec.followAi || !scopeRec.activeApp) &&
        !this.#isSameAppInScope(app, scopeRec)
      ) {
        const known = this.registry.getMeta(app);
        scopeRec.activeApp = known?.bundleId || app;
        scopeRec.bundleId = known?.bundleId ?? null;
        scopeRec.pid = known?.pid ?? null;
        scopeRec.appDisplayName = known?.appDisplayName || app;
        scopeRec.windowTitle = known?.windowTitle ?? null;
        scopeRec.activeSnapshotId =
          this.registry.getLatestSnapshot(known?.bundleId || app)?.id ?? null;
        scopeRec.updatedAt = Date.now();
      }

      if (effectiveSignal?.aborted) {
        if (isTakeoverAbortedError(effectiveSignal.reason)) {
          return this.#buildOperationAbortedResult(name, effectiveSignal.reason);
        }
        return {
          isError: true,
          content: [{ type: "text", text: "[CANCELLED] 调用已在发送前取消。" }],
        };
      }
      this.takeoverController.assertMayDispatch(operation, { isRead: !isMutating });

      const preMeta = boundFrame?.meta || (app ? this.registry.getMeta(app) : null);
      const preSnap =
        boundFrame?.snapshot ||
        validatedSnapshot ||
        (parsedRef.snapshotId ? this.registry.ledger.getSnapshot(parsedRef.snapshotId) : null) ||
        (app ? this.registry.getLatestSnapshot(preMeta?.bundleId || app) : null);
      const initialRouteScope = this.registry.buildRouteScope(preMeta, {
        snapshot: preSnap,
        windowId: windowDelivery?.windowId || null,
      });
      const preFocusObs =
        app && (coordinateWrite || name === "click" || name === "drag" || !initialRouteScope?.windowId)
          ? await this.registry.captureWindowObservation(app, {
              desktopHelperClient: this.desktopHelperClient,
              preferredTitle: preMeta?.windowTitle || "",
            })
          : null;
      routeScope = this.registry.buildRouteScope(preMeta, {
        snapshot: preSnap,
        windowId: windowDelivery?.windowId || preFocusObs?.wid || null,
      });
      this.#registerOperationTarget(
        operation,
        app,
        preMeta,
        windowDelivery?.windowId || routeScope?.windowId || args.window_id
      );
      if (operation) {
        const preElForQuery =
          validatedElement ||
          (parsedRef?.hasElementRef ? preSnap?.elements?.get(parsedRef.rawIndex) || preMeta?.elements?.get(parsedRef.rawIndex) : null);
        operation.queryTerm = extractReusableQueryTerm({
          toolName: name,
          cleanArgs,
          preElement: preElForQuery,
          isSecure: Boolean(preElForQuery?.isSecure),
        });
      }

      const scopePinnedWid = scopeRec
        ? Number(scopeRec.pinnedWindowId || 0) > 0
          ? Number(scopeRec.pinnedWindowId)
          : 0
        : Number(this.state.pinnedWindowId || 0) > 0
          ? Number(this.state.pinnedWindowId)
          : 0;
      const effectiveWindowDelivery = windowDelivery
        ? scopePinnedWid > 0 && !windowDelivery.requiredWindowId
          ? { ...windowDelivery, pinned: true, requiredWindowId: scopePinnedWid }
          : windowDelivery
        : scopePinnedWid > 0
          ? { pinned: true, windowId: scopePinnedWid, requiredWindowId: scopePinnedWid }
          : null;

      if (isAiSource && app) {
        const live = await this.registry.resolveProcessIdentity(preMeta?.pid);
        if (!live?.processToken || live.alive === false || live.pid !== preMeta?.pid ||
            live.processToken !== preMeta?.processToken) {
          if (coordinateWrite) throw staleFrame();
          throw new TakeoverAbortedError(
            "未发送操作：无法确认目标进程代次。请调用 get_app_state 重新读取。", { code: "STALE_REF" }
          );
        }
      }
      if (boundFrame) {
        const liveWid = preFocusObs?.wid ||
          (preFocusObs?.windowIds?.length === 1 ? preFocusObs.windowIds[0] : null);
        if (preFocusObs?.focusedExcludedWindow || liveWid !== boundFrame.shot.windowId ||
            (effectiveWindowDelivery?.windowId && effectiveWindowDelivery.windowId !== liveWid)) throw staleFrame();
        // Also gate the final native send, after async focus/security checks.
        operation.assertCurrentFrame = () => {
          if (resolveFrame()?.shot !== boundFrame.shot) throw staleFrame();
        };
        operation.assertCurrentFrame();
      }

      touchedTargetOs = true;
      const dispatched = await this.actionExecutor.dispatch({
        boundFrame,
        name,
        app,
        cleanArgs,
        parsedRef,
        validatedElement,
        validatedSnapshot,
        shouldFollow,
        eventSource: isAiSource ? "ai" : "ui",
        fallbackDims: scopeRec
          ? {
              width: scopeRec.frameWidth,
              height: scopeRec.frameHeight,
              sameApp: this.#isSameAppInScope(app, scopeRec),
            }
          : {
              width: this.state.frameWidth,
              height: this.state.frameHeight,
              sameApp: this.#isSameActiveApp(app),
            },
        operation,
        windowDelivery: effectiveWindowDelivery,
        routeScope,
        focusScope,
        liveWindowObs: preFocusObs,
      });
      lastRouteKey = dispatched.actionRouteKey || lastRouteKey;
      if (isAiSource && dispatched.result && !dispatched.result.isError && !dispatched.isStalePinnedRef) {
        deliveredAction = dispatched;
        // A successful write consumes the prior frame. Only a returned image
        // can authorize a subsequent coordinate action, never an aborted read.
        this.registry.bindCoordinateFrame(session, view, null);
      }

      if (dispatched.actionEvent) {
        this.#pushScopedActionEvent(effectivePreviewScope, dispatched.actionEvent, {
          mirrorToGlobal: source !== "ui" || !effectivePreviewScope,
        });
      }

      if (dispatched.isStalePinnedRef) {
        this.state.headlessStats.staleRefsBlocked += 1;
        return dispatched.result;
      }

      let result = dispatched.result;
      let businessWindowTransition = false;
      if (name === "click" && result && !result.isError && Number(preFocusObs?.wid || 0) > 0) {
        const postFocusObs = await this.registry.captureWindowObservation(app, {
          desktopHelperClient: this.desktopHelperClient,
        });
        if (this.registry.detectNewWindowTransition(preFocusObs, postFocusObs)) {
          businessWindowTransition = true;
          this.registry.recordObservedWindowTransition(app, preMeta, postFocusObs);
        }
      }
      if (app && focusScope) {
        const stolen = await focusScope.enforce(dispatched.actionRouteKey, {
          recordRoutePenalty: !businessWindowTransition,
          routeScope,
        });
        focusScope.finish(dispatched.actionRouteKey, {
          alreadyRecorded: Boolean(stolen),
          recordRoutePenalty: !businessWindowTransition,
          routeScope,
        });
        focusFinalized = true;
      }

      // Safe .readOnly post-action read-back & closed-loop delivery verification
      if (result && !result.isError && app) {
        const postCheck = await this.#checkAppRunning(this.actionPeer, app);
        if (postCheck.running === false) {
          this.registry.markAppStale(dispatched.preAppKey, "app_exited");
          if (this.#isSameActiveApp(app)) {
            this.#detachExitedActiveApp(postCheck.apps?.filter((a) => a.isRunning));
          } else {
            this.registry.deleteMeta(app);
          }
          const exitReceipt = buildActionReceipt({
            dispatch: "sent",
            effect: "unconfirmed",
            route: dispatched.actionRouteKey,
            requestedRoute: dispatched.requestedRoute,
            deliveryScope: result?.deliveryScope,
            target: dispatched.dispatchTarget,
            hint: "动作已发送，目标应用随后退出。",
          });
          return attachDeliveryReceipt(
            {
              isError: false,
              content: [{ type: "text", text: "Action completed; target app exited." }],
            },
            exitReceipt
          );
        }

        this.state.headlessStats.totalMutations += 1;

        if (isAiSource) {
          const verifiedOut = await this.actionExecutor.verifyAndFormatReadBack({
            name,
            cleanArgs,
            parsedRef,
            ...dispatched,
            checkAppRunningFn: () => this.#checkAppRunning(this.actionPeer, app),
            readWindowObservationFn: (tgt) =>
              this.#readWindowObservation(tgt, { signal: effectiveSignal }),
            onBeforeReadBackFn: () => focusScope?.enterObservationPhase?.(),
            readBackStateFn: () =>
              this.#safeGetAppState(
                this.actionPeer,
                { app },
                {
                  updateActiveApp: shouldFollow,
                  allowLaunch: false,
                  observationalOnly: true,
                  onActionFrame: (meta) => { observedFrame = meta; },
                  operation,
                  previewScope: effectivePreviewScope,
                }
              ),
            onReclaimFocusFn: () => focusScope?.enforceObservation?.(),
            onAfterReadBackFn: () => focusScope?.exitObservationPhase?.(),
          });
          if (verifiedOut.verified) {
            this.state.headlessStats.verifiedMutations += 1;
          }
          result = verifiedOut.result;
          rememberFrame(result);
        } else {
          attachDeliveryReceipt(
            result,
            buildActionReceipt({
              dispatch: "sent",
              effect: dispatched.directDeliveryVerified ? "verified" : "unconfirmed",
              route: dispatched.actionRouteKey,
              requestedRoute: dispatched.requestedRoute,
              deliveryScope: dispatched.result?.deliveryScope,
              target: dispatched.dispatchTarget,
            })
          );
          if (this.sseClients.size > 0 && shouldFollow) {
            if (dispatched.directDeliveryVerified) {
              this.state.headlessStats.verifiedMutations += 1;
            }
            void this.#captureStreamFrameOnce();
          }
        }
        if (effectivePreviewScope) {
          this.webAdapter.broadcastState(effectivePreviewScope);
        }
        if (source !== "ui" || !effectivePreviewScope) {
          this.webAdapter.broadcastState(null);
        }
      }

      this.webAdapter.ensureStreamLoop();
      return result;
    } catch (err) {
      // Includes takeover during the initial app/window post-check, before verification.
      if (deliveredAction && isTakeoverAbortedError(err)) {
        return this.actionExecutor.interruptedReadBack(deliveredAction, err).result;
      }
      if (
        err?.code === "SECURITY_PROMPT_PROTECTED" ||
        err?.code === "SECURITY_PROMPT_UNVERIFIED"
      ) {
        if (!err?._promptRefusalRecorded) {
          this.actionMetrics.recordPromptRefusal();
        }
        if (err?.deliveryState === "sent_unknown") {
          this.actionMetrics.recordDispatchUnknown();
        }
        const secReceipt = buildActionReceipt({
          dispatch: err.deliveryState === "sent_unknown" ? "sent_unknown" : "not_sent",
          effect: "not_checked",
          code: err.deliveryState === "sent_unknown" ? "WRITE_OUTCOME_UNKNOWN" : err.code,
          route: lastRouteKey,
        });
        return attachDeliveryReceipt(
          {
            isError: true,
            deliveryState: err.deliveryState || "not_sent",
            fatal: true,
            code: err.code,
            ...(err.securityPrompt ? { securityPrompt: err.securityPrompt } : {}),
            content: [{ type: "text", text: err.message }],
          },
          secReceipt
        );
      }
      if (LOCKED_SESSION_POSIX_RE.test(String(err?.message || ""))) {
        this.#screenLockedBackoff = true;
        return {
          isError: true,
          content: [{ type: "text", text: LOCKED_SESSION_MESSAGE }],
        };
      }
      throw err;
    } finally {
      if (operation) delete operation.assertCurrentFrame;
      this.#currentOperationPreviewScope = prevOpPreviewScope;
      if (!focusFinalized && touchedTargetOs && app && focusScope) {
        try {
          const stolen = await focusScope.enforce(lastRouteKey, { routeScope });
          focusScope.finish(lastRouteKey, { alreadyRecorded: Boolean(stolen), routeScope });
          focusFinalized = true;
        } catch {}
      }
      if (isAiSource) {
        this.state.aiStatus = "idle";
        if (scopeRec) {
          scopeRec.aiStatus = "idle";
          this.webAdapter.broadcastState(effectivePreviewScope);
        }
        this.webAdapter.broadcastState(null);
      }
    }
  }

  async #readWindowObservation(
    target,
    { maxNodes = 800, maxObservations = 500, budgetMs = 450, signal = null } = {}
  ) {
    if (signal?.aborted) return null;
    const rawPid = target?.pid;
    const numPid =
      typeof rawPid === "boolean" || rawPid === "" || rawPid === null || rawPid === undefined
        ? 0
        : Number(rawPid);
    const validPid = Number.isSafeInteger(numPid) && numPid >= 1 && numPid <= 2_147_483_647;
    const rawWid = target?.windowId ?? target?.wid;
    const numWid =
      typeof rawWid === "boolean" || rawWid === "" || rawWid === null || rawWid === undefined
        ? 0
        : Number(rawWid);
    const validWindowId =
      Number.isSafeInteger(numWid) && numWid >= 1 && numWid <= 4_294_967_295;
    if (
      !this.axBridge ||
      this.axBridge.enabled === false ||
      typeof this.axBridge.observeWindow !== "function"
    ) {
      return null;
    }
    if (!validPid || !validWindowId) {
      return normalizeWindowObservation({
        source: "native_ax",
        sourceTrusted: false,
        walk_complete: false,
        elements_complete: false,
        observations_truncated: false,
        elements: [],
        incompleteReasons: [validPid ? "window_mismatch" : "process_changed"],
      });
    }
    const raw = await this.axBridge
      .observeWindow({
        pid: numPid,
        processToken: target?.processToken || null,
        wid: numWid,
        bundleId: target?.bundleId || null,
        maxNodes,
        maxObservations,
        budgetMs,
      })
      .catch(() => null);
    if (!raw || typeof raw !== "object") {
      return normalizeWindowObservation({
        source: "native_ax",
        sourceTrusted: false,
        walk_complete: false,
        elements_complete: false,
        observations_truncated: false,
        elements: [],
        incompleteReasons: ["ax_read_error"],
      });
    }
    return normalizeWindowObservation(raw);
  }

  /**
   * Read a single `WindowObservation` inside `#runSerializedAction` so multi-sample REPL verifiers
   * yield the serial queue cleanly between polling gaps.
   */
  async sampleWindowObservation({
    app,
    windowId = null,
    expectedTarget = null,
    appIdentity = null,
    budgetMs = 450,
    deadlineAt = null,
    nowFn = Date.now,
    signal = null,
    operation = null,
  } = {}) {
    return this.#runSerializedAction(async () => {
      if (operation) {
        this.takeoverController.assertMayDispatch(operation, { isRead: true });
      }
      if (signal?.aborted) {
        return null;
      }
      const makeTimeLimitObs = () =>
        normalizeWindowObservation({
          source: "native_ax",
          sourceTrusted: false,
          walk_complete: false,
          elements_complete: false,
          observations_truncated: false,
          elements: [],
          incompleteReasons: ["time_limit"],
        });
      if (deadlineAt !== null && nowFn() >= deadlineAt) {
        return makeTimeLimitObs();
      }
      let resolvedIdentity = null;
      if (!expectedTarget && !appIdentity && app) {
        const own = await this.checkVerifyTargetOwnership(app, null, { signal });
        if (!own?.ok) {
          return normalizeWindowObservation({
            source: "native_ax",
            sourceTrusted: false,
            walk_complete: false,
            elements_complete: false,
            observations_truncated: false,
            elements: [],
            incompleteReasons: [own?.reason === "window_mismatch" ? "window_mismatch" : "process_changed"],
          });
        }
        resolvedIdentity = own.appIdentity || null;
      }
      const identity = expectedTarget || appIdentity || resolvedIdentity;
      const meta =
        (app ? this.#lookupVerifyCachedMeta(app) : null) ||
        (identity?.bundleId ? this.registry?.getMeta?.(identity.bundleId) || null : null);
      const hasExplicitWid = windowId !== null && windowId !== undefined;
      const cacheMatchesIdentity = Boolean(
        identity &&
          meta &&
          typeof meta.bundleId === "string" &&
          meta.bundleId.trim().toLowerCase() === String(identity.bundleId || "").trim().toLowerCase() &&
          Number(meta.pid) === Number(identity.pid) &&
          typeof meta.processToken === "string" &&
          meta.processToken.trim() !== "" &&
          meta.processToken.trim() === String(identity.processToken || "").trim()
      );
      const rawCachedWid = Number(meta?.windowId || 0);
      const validCachedWid =
        Number.isSafeInteger(rawCachedWid) && rawCachedWid >= 1 && rawCachedWid <= 4_294_967_295
          ? rawCachedWid
          : null;
      let targetWid = expectedTarget
        ? expectedTarget.windowId ?? (hasExplicitWid ? windowId : null)
        : hasExplicitWid
          ? windowId
          : cacheMatchesIdentity
            ? validCachedWid
            : null;
      if (!expectedTarget && !hasExplicitWid && !(Number(targetWid) > 0) && identity?.pid > 0) {
        const focusObs = await resolveFocusedWindowObservation({
          pid: identity.pid,
          windowTitle: cacheMatchesIdentity ? meta?.windowTitle || "" : "",
          desktopHelperClient: this.desktopHelperClient,
          axBridge: this.axBridge,
          allowListWindowsFallback: false,
        }).catch(() => null);
        if (Number(focusObs?.wid) > 0) {
          targetWid = Number(focusObs.wid);
        }
      }
      if (deadlineAt !== null && nowFn() >= deadlineAt) {
        return makeTimeLimitObs();
      }
      const effectiveBudgetMs =
        deadlineAt !== null ? Math.min(budgetMs, Math.max(1, deadlineAt - nowFn())) : budgetMs;
      return this.#readWindowObservation(
        {
          bundleId: identity?.bundleId || null,
          pid: identity?.pid || null,
          processToken: identity?.processToken || null,
          windowId: targetWid,
        },
        { budgetMs: effectiveBudgetMs, signal }
      );
    });
  }

  async #tryCaptureHelperWindowJpeg({
    app,
    pid,
    windowId,
    t0 = Date.now(),
    refreshGeometry = false,
    broadcast = false,
    requireActiveUnchanged = false,
    scopeRec = null,
  }) {
    const helperDiag = this.desktopHelperClient?.getDiagnostics?.() || null;
    if (
      !(windowId > 0) ||
      !(pid > 0) ||
      !helperDiag?.available ||
      !helperDiag.capabilities?.screenRecordingPreflight
    ) {
      return false;
    }
    const viewState = scopeRec || this.state;
    const getEpoch = () => (scopeRec ? scopeRec.activeSelectionEpoch : this.#activeSelectionEpoch);
    const isSame = (target) =>
      scopeRec ? this.#isSameAppInScope(target, scopeRec) : this.#isSameActiveApp(target);
    const startEpoch = getEpoch();
    const metaCached = this.registry.getMeta(app);
    const cap = await this.desktopHelperClient
      .captureWindowJpeg({
        pid,
        processToken: metaCached?.processToken || null,
        windowId,
      })
      .catch(() => null);
    if (!cap?.data) return false;
    if (cap.windowId > 0 && Number(cap.windowId) !== windowId) return false;
    if (
      getEpoch() !== startEpoch ||
      (requireActiveUnchanged && (!isSame(app) || viewState.pinnedWindowId !== windowId))
    ) {
      return false;
    }
    if (cap.width) viewState.frameWidth = cap.width;
    if (cap.height) viewState.frameHeight = cap.height;
    if (cap.title && cap.title !== viewState.windowTitle) {
      viewState.windowTitle = cap.title;
    }
    if (refreshGeometry) {
      await this.#refreshActivePreviewGeometry({
        app,
        windows: cap.boundsPt
          ? [
              {
                pid,
                windowId,
                layer: 0,
                title: cap.title || viewState.windowTitle || "",
                alpha: 1,
                onScreen: true,
                boundsPt: cap.boundsPt,
              },
            ]
          : null,
        allowHelperQuery: !cap.boundsPt,
        selectAsActive: !scopeRec,
        scopeRec,
      }).catch(() => {});
      if (getEpoch() !== startEpoch || !isSame(app)) {
        return false;
      }
    }
    this.previewStreamManager.setTargetStreamPaused(viewState.targetKey, false, null);
    viewState.streamPaused = false;
    viewState.streamPausedReason = null;
    const imageItem = { type: "image", mimeType: cap.mimeType || "image/jpeg", data: cap.data };
    const latency = Math.max(0, Date.now() - t0);
    const frameMeta = {
      targetKey: viewState.targetKey,
      geometryRev: viewState.geometryRev,
      windowId,
    };
    if (scopeRec) {
      this.#updateScopeFrame(scopeRec, imageItem, latency, { frameMeta });
    } else {
      this.webAdapter.updateFrameFromImageItem(imageItem, latency, { frameMeta });
    }
    if (broadcast) {
      this.webAdapter.broadcastState(scopeRec ? scopeRec.scopeId : null);
    }
    return true;
  }

  async #captureStreamFrameForTarget(scopeRec = null) {
    const viewState = scopeRec || this.state;
    if (!viewState?.activeApp) return;
    const scopeId = scopeRec ? scopeRec.scopeId : null;
    const getEpoch = () => (scopeRec ? scopeRec.activeSelectionEpoch : this.#activeSelectionEpoch);
    const isSame = (target) =>
      scopeRec ? this.#isSameAppInScope(target, scopeRec) : this.#isSameActiveApp(target);
    const targetApp = viewState.activeApp;
    const startEpoch = getEpoch();

    if (!(viewState.pid && isProcessAlive(viewState.pid))) {
      const listRes = await this.streamPeer.callTool("list_apps", {}, 4_000);
      if (getEpoch() !== startEpoch || !isSame(targetApp)) return;
      const parsed = parseAppsList(extractResultText(listRes));
      const runningMatch =
        findRunningApp(parsed, targetApp) ||
        (viewState.appDisplayName ? findRunningApp(parsed, viewState.appDisplayName) : null);
      if (!runningMatch) {
        if (getEpoch() === startEpoch && isSame(targetApp)) {
          if (scopeRec) {
            this.#detachExitedAppFromScopes(targetApp);
          } else {
            this.#detachExitedActiveApp(parsed.filter((a) => a.isRunning));
          }
        }
        return;
      }
      this.state.runningApps = parsed.filter((a) => a.isRunning);
    }

    const t0 = Date.now();
    const pinnedWid = viewState.pinnedWindowId;
    if (pinnedWid > 0) {
      const helperCaptured = await this.#tryCaptureHelperWindowJpeg({
        app: targetApp,
        pid: viewState.pid,
        windowId: pinnedWid,
        t0,
        refreshGeometry: true,
        broadcast: true,
        requireActiveUnchanged: true,
        scopeRec,
      });
      if (helperCaptured || getEpoch() !== startEpoch) {
        return;
      }
      // Pinned windows MUST NOT fall back to app-scoped OCU screenshots (wrong window provenance).
      if (this.previewStreamManager.needsJpegPolling(viewState.targetKey)) {
        await this.#refreshActivePreviewGeometry({
          app: targetApp,
          allowHelperQuery: Boolean(this.desktopHelperClient?.available),
          selectAsActive: !scopeRec,
          scopeRec,
        }).catch(() => {});
        if (getEpoch() !== startEpoch || !isSame(targetApp)) return;
        const hist = scopeRec ? scopeRec.frameHistory : this.webAdapter.frameHistory;
        const lastHist = hist[hist.length - 1] || null;
        if (!lastHist || Number(lastHist.windowId) !== pinnedWid) {
          if (scopeRec) {
            scopeRec.latestFrameBytes = null;
          } else {
            this.webAdapter.latestFrameBytes = null;
          }
        }
        this.previewStreamManager.setTargetStreamPaused(
          viewState.targetKey,
          true,
          "pinned_window_capture_unavailable"
        );
        viewState.streamPaused = true;
        viewState.streamPausedReason = "pinned_window_capture_unavailable";
        this.webAdapter.broadcastState(scopeId);
      }
      return;
    }

    let res = await this.streamPeer.callTool(
      "get_app_state",
      {
        app: targetApp,
        include_ax: false,
        include_screenshot: true,
        window_placement: "keep",
      },
      8_000
    );
    this.#screenLockedBackoff = false;
    this.#ocuObservationStats.checkedAt = Date.now();
    this.#ocuObservationStats.streamOk = !res?.isError;
    if (!res?.isError && getEpoch() === startEpoch && isSame(targetApp)) {
      const upgraded = await this.#upgradeTinyFloatingWindowResult(res, viewState.pid);
      if (getEpoch() !== startEpoch || !isSame(targetApp)) return;
      res = upgraded.result;
      const dt = Date.now() - t0;
      const meta = parseSnapshotMetadata(extractResultText(res));
      if (upgraded.override?.windowTitle) {
        meta.windowTitle = upgraded.override.windowTitle;
      }
      if (meta.pid) viewState.pid = meta.pid;
      if (meta.bundleId) viewState.bundleId = meta.bundleId;
      const img = extractResultImage(res);
      if (img) {
        const dims = img.data ? parseImageDimensions(Buffer.from(img.data, "base64")) : null;
        if (!scopeRec) {
          if (meta.windowTitle && meta.windowTitle !== viewState.windowTitle) {
            viewState.windowTitle = meta.windowTitle;
            viewState.appDisplayName = meta.appDisplayName || viewState.appDisplayName;
            this.webAdapter.broadcastState(scopeId);
          }
          if (dims) {
            viewState.frameWidth = dims.width;
            viewState.frameHeight = dims.height;
          }
        }
        const published = await this.#refreshAndPublishPreviewFrame({
          app: targetApp,
          pid: viewState.pid,
          img,
          latencyMs: dt,
          provenWid: Number(upgraded.override?.wid || meta.windowId || 0) || null,
          forceCheckMultiWindow: true,
          scopeRec,
        }).catch(() => false);
        if (scopeRec && published) {
          if (dims) {
            viewState.frameWidth = dims.width;
            viewState.frameHeight = dims.height;
          }
          if (meta.windowTitle && meta.windowTitle !== viewState.windowTitle) {
            viewState.windowTitle = meta.windowTitle;
            viewState.appDisplayName = meta.appDisplayName || viewState.appDisplayName;
            this.webAdapter.broadcastState(scopeId);
          }
        }
      } else if (!scopeRec && meta.windowTitle && meta.windowTitle !== viewState.windowTitle) {
        viewState.windowTitle = meta.windowTitle;
        viewState.appDisplayName = meta.appDisplayName || viewState.appDisplayName;
        this.webAdapter.broadcastState(scopeId);
      }
    }
  }

  /**
   * Capture a single screenshot-only frame on the dedicated `streamPeer`
   * so `actionPeer`'s AX element indexes are NEVER invalidated.
   */
  async #captureStreamFrameOnce() {
    if (this.streamInFlight || !this.#hasAnyActivePreviewApp()) return;
    this.streamInFlight = true;
    try {
      const activeScopes = this.webAdapter.getActiveSseScopes();
      const targets = [];
      if (activeScopes.size === 0) {
        if (this.state.activeApp) targets.push(null);
      } else {
        for (const s of activeScopes) {
          if (!s) {
            if (this.state.activeApp) targets.push(null);
          } else {
            const rec = this.#previewScopes.get(s);
            if (rec?.activeApp) targets.push(rec);
          }
        }
      }
      for (const targetRec of targets) {
        await this.#captureStreamFrameForTarget(targetRec);
      }
    } catch (err) {
      this.#screenLockedBackoff = LOCKED_SESSION_POSIX_RE.test(String(err?.message || ""));
    } finally {
      this.streamInFlight = false;
    }
  }

  /**
   * Refresh preview geometry once with multi-window ambiguity evaluated up front,
   * then publish the captured frame with matching metadata.
   */
  async #refreshAndPublishPreviewFrame({
    app,
    pid = 0,
    img,
    latencyMs = 0,
    provenWid = null,
    minWinCount = 0,
    forceCheckMultiWindow = true,
    scopeRec = null,
  }) {
    const viewState = scopeRec || this.state;
    const getEpoch = () => (scopeRec ? scopeRec.activeSelectionEpoch : this.#activeSelectionEpoch);
    const isSame = (target) =>
      scopeRec ? this.#isSameAppInScope(target, scopeRec) : this.#isSameActiveApp(target);
    const startEpoch = getEpoch();
    let ambiguousEvaluated = false;
    let multiWindowAmbiguous = false;
    let resolvedSelectedWid = 0;
    const prevScopeWid =
      scopeRec && isSame(app) && Number(scopeRec.windowId) > 0 ? Number(scopeRec.windowId) : 0;
    const preferredWindowId = scopeRec
      ? prevScopeWid > 0
        ? prevScopeWid
        : Number(provenWid || 0) || null
      : null;
    const geomRes = await this.#refreshActivePreviewGeometry({
      app,
      pid,
      allowHelperQuery: Boolean(this.desktopHelperClient?.available),
      selectAsActive: !scopeRec,
      preferredWindowId,
      scopeRec,
      resolveReadOnlyOverride: ({ selectedWid, helperWinCount: liveHelperWinCount }) => {
        ambiguousEvaluated = true;
        resolvedSelectedWid = Number(selectedWid || 0);
        const helperWinCount = Math.max(Number(minWinCount || 0), liveHelperWinCount);
        multiWindowAmbiguous = Boolean(
          forceCheckMultiWindow &&
            helperWinCount > 1 &&
            (!provenWid || (selectedWid > 0 && provenWid !== selectedWid))
        );
        return multiWindowAmbiguous
          ? {
              readOnlyOverride: true,
              readOnlyReasonOverride: "ambiguous_multi_window_stream",
            }
          : null;
      },
    }).catch(() => null);
    if (getEpoch() !== startEpoch || !isSame(app)) {
      return false;
    }
    if (scopeRec && geomRes?.notFound) {
      return false;
    }
    const effectiveWid = Number(resolvedSelectedWid || viewState.windowId || 0);
    if (!ambiguousEvaluated && forceCheckMultiWindow) {
      const availWinLen = Array.isArray(viewState.availableWindows)
        ? viewState.availableWindows.length
        : this.previewStreamManager.availableWindows.length;
      const helperWinCount = Math.max(Number(minWinCount || 0), availWinLen);
      multiWindowAmbiguous = Boolean(
        helperWinCount > 1 &&
          (!provenWid || (effectiveWid > 0 && provenWid !== effectiveWid))
      );
    }
    const explicitWindowMismatch = Boolean(
      (effectiveWid > 0 && provenWid > 0 && provenWid !== effectiveWid) ||
        (prevScopeWid > 0 && provenWid > 0 && provenWid !== prevScopeWid)
    );
    const unprovenScopedWindowFrame = Boolean(
      scopeRec &&
        prevScopeWid > 0 &&
        !provenWid &&
        !geomRes?.geometry?.singleWindowProven
    );
    if (scopeRec && (multiWindowAmbiguous || explicitWindowMismatch || unprovenScopedWindowFrame)) {
      return false;
    }
    const frameMeta = {
      targetKey: viewState.targetKey,
      geometryRev: viewState.geometryRev,
      windowId: multiWindowAmbiguous ? provenWid : provenWid || viewState.windowId || null,
      ambiguous: multiWindowAmbiguous,
    };
    if (scopeRec) {
      this.#updateScopeFrame(scopeRec, img, latencyMs, { frameMeta });
    } else {
      this.webAdapter.updateFrameFromImageItem(img, latencyMs, { frameMeta });
    }
    return true;
  }

  async #handleGetWindows({ scopeId = null } = {}) {
    const cleanScope = sanitizePreviewScope(scopeId || "") || null;
    const scopeRec = cleanScope ? this.#getPreviewScope(cleanScope) : null;
    if (cleanScope && !scopeRec) {
      return {
        ok: true,
        windows: [],
        pinnedWindowId: null,
        targetKey: null,
      };
    }
    const viewState = scopeRec || this.state;
    if (viewState.activeApp && this.desktopHelperClient?.available) {
      await this.#refreshActivePreviewGeometry({
        app: viewState.activeApp,
        allowHelperQuery: true,
        selectAsActive: !cleanScope,
        scopeRec,
      }).catch(() => {});
    }
    return {
      ok: true,
      windows: cleanScope ? scopeRec.availableWindows : this.previewStreamManager.availableWindows,
      pinnedWindowId: viewState.pinnedWindowId,
      targetKey: viewState.targetKey,
    };
  }

  async #handleVideoSubscribe(data = {}) {
    const cleanScope = sanitizePreviewScope(data.scopeId || "") || null;
    const scopeRec = cleanScope ? this.#getPreviewScope(cleanScope) : null;
    if (cleanScope && !scopeRec) {
      return this.previewStreamManager.subscribe({
        viewId: data.viewId,
        scopeId: cleanScope,
        targetKey: null,
        allowActiveFallback: false,
        supportsWebCodecs: data.supportsWebCodecs !== false,
        webCodecsReason: data.webCodecsReason || null,
      });
    }
    const viewState = scopeRec || this.state;
    const existingGeom = viewState.targetKey
      ? this.previewStreamManager.getGeometry(viewState.targetKey)
      : !cleanScope
        ? this.previewStreamManager.getActiveGeometry()
        : null;
    if (viewState.activeApp && !existingGeom) {
      await this.#refreshActivePreviewGeometry({
        app: viewState.activeApp,
        allowHelperQuery: true,
        selectAsActive: !cleanScope,
        scopeRec,
      }).catch(() => {});
    }
    if (
      cleanScope &&
      data.targetKey &&
      viewState.targetKey &&
      data.targetKey !== viewState.targetKey
    ) {
      return {
        mode: "jpeg",
        viewId: String(data.viewId || "").trim() || null,
        targetKey: viewState.targetKey,
        reason: "scope_target_mismatch",
        brokerBootId: this.brokerBootId,
      };
    }
    return this.previewStreamManager.subscribe({
      viewId: data.viewId,
      scopeId: cleanScope,
      targetKey: cleanScope ? viewState.targetKey || null : data.targetKey || viewState.targetKey,
      allowActiveFallback: !cleanScope,
      supportsWebCodecs: data.supportsWebCodecs !== false,
      webCodecsReason: data.webCodecsReason || null,
    });
  }

  async #handleVideoControl(data = {}) {
    const cleanScope = sanitizePreviewScope(data.scopeId || "") || null;
    return this.previewStreamManager.handleControl({
      ...data,
      scopeId: cleanScope,
    });
  }

  async #handleSelectApp(target, data = {}) {
    const cleanScope = sanitizePreviewScope(data.scopeId || "") || null;
    const scopeRec = cleanScope ? this.#getOrCreatePreviewScope(cleanScope) : null;
    const viewState = scopeRec || this.state;
    const isSame = (t) => (scopeRec ? this.#isSameAppInScope(t, scopeRec) : this.#isSameActiveApp(t));
    const bumpEpoch = () => {
      if (scopeRec) scopeRec.activeSelectionEpoch += 1;
      else this.#activeSelectionEpoch += 1;
    };
    const prevFollow = viewState.followAi;
    const prevPinned = viewState.pinnedWindowId;
    if (typeof data.followAi === "boolean") {
      viewState.followAi = data.followAi;
    }
    const reqWid = Number(data.windowId) > 0 ? Number(data.windowId) : null;
    if (reqWid !== null) {
      if (viewState.pinnedWindowId !== reqWid) bumpEpoch();
      viewState.pinnedWindowId = reqWid;
    } else if (!isSame(target) || data.windowId === null || data.windowId === "") {
      if (viewState.pinnedWindowId !== null || !isSame(target)) {
        bumpEpoch();
      }
      viewState.pinnedWindowId = null;
    }

    let focusScope = null;
    let focusFinished = false;
    try {
      focusScope = await this.focusPolicyGuard.beginGuard(target);
      const selRes = await this.#safeGetAppState(
        this.actionPeer,
        {
          app: target,
          include_ax: true,
          include_screenshot: !(reqWid > 0),
          max_tree_nodes: 400,
        },
        {
          updateActiveApp: true,
          allowLaunch: true,
          preservePinnedWindow: true,
          previewScope: cleanScope,
          scopeOnly: Boolean(scopeRec),
        }
      );
      const stolen = await focusScope.enforce("select_app");
      focusScope.finish("select_app", { alreadyRecorded: stolen });
      focusFinished = true;
      if (selRes?.isError) {
        viewState.pinnedWindowId = prevPinned;
        viewState.followAi = prevFollow;
        return {
          ok: false,
          error: extractResultText(selRes) || "该应用当前没有可捕获的窗口",
          state: this.webAdapter.publicState(cleanScope),
        };
      }

      const geomRes = await this.#refreshActivePreviewGeometry({
        app: target,
        allowHelperQuery: true,
        selectAsActive: !scopeRec,
        scopeRec,
      });
      if (reqWid && geomRes.notFound) {
        viewState.pinnedWindowId = prevPinned;
        await this.#refreshActivePreviewGeometry({
          app: target,
          allowHelperQuery: true,
          selectAsActive: !scopeRec,
          scopeRec,
        }).catch(() => {});
        if (!scopeRec) {
          this.#syncPreviewStateFields();
        }
        return {
          ok: false,
          statusCode: 404,
          error: `指定的目标窗口 (${reqWid}) 不存在或已关闭`,
          state: this.webAdapter.publicState(cleanScope),
        };
      }

      await this.#tryCaptureHelperWindowJpeg({
        app: target,
        pid: viewState.pid,
        windowId: reqWid,
        refreshGeometry: false,
        broadcast: false,
        scopeRec,
      });

      viewState.lastActivityAt = Date.now();
      this.webAdapter.broadcastState(cleanScope);
      this.webAdapter.ensureStreamLoop();
      return this.webAdapter.publicState(cleanScope);
    } catch (err) {
      viewState.pinnedWindowId = prevPinned;
      viewState.followAi = prevFollow;
      throw err;
    } finally {
      if (focusScope && !focusFinished) {
        try {
          const stolen = await focusScope.enforce("select_app");
          focusScope.finish("select_app", { alreadyRecorded: Boolean(stolen) });
        } catch {}
      }
    }
  }

  async #handleBringToFront(target, { scopeId = null } = {}) {
    const cleanScope = sanitizePreviewScope(scopeId || "") || null;
    const scopeRec = cleanScope ? this.#getPreviewScope(cleanScope) : null;
    if (cleanScope) {
      if (!scopeRec || !scopeRec.activeApp) {
        return {
          ok: false,
          statusCode: 409,
          code: "STALE_VIEW",
          error: "当前会话尚未绑定后台窗口",
        };
      }
      if (target && !this.#isSameAppInScope(target, scopeRec)) {
        return {
          ok: false,
          statusCode: 409,
          code: "STALE_VIEW",
          error: "Active app changed before bring-to-front; ignored stale target",
        };
      }
    }
    const viewState = cleanScope ? scopeRec : this.state;
    const effectiveTarget = cleanScope ? target || scopeRec.activeApp : target;
    const isSame = (t) =>
      cleanScope ? Boolean(scopeRec && this.#isSameAppInScope(t, scopeRec)) : this.#isSameActiveApp(t);
    const targetMeta = effectiveTarget ? this.registry.getMeta(effectiveTarget) : null;
    const targetPid =
      effectiveTarget && isSame(effectiveTarget) ? viewState?.pid || targetMeta?.pid : targetMeta?.pid;
    this.takeoverController.requestPause({
      reason: "ui_bring_to_front",
      source: "ui",
      rule: "ui_bring_to_front",
      label: `置顶原窗口接管 · ${targetMeta?.appDisplayName || viewState?.appDisplayName || effectiveTarget || "目标窗口"}`,
      targetApp: targetMeta?.bundleId || effectiveTarget || null,
      targetPid: targetPid || null,
      transfersFocusToTarget: true,
    });
    this.focusPolicyGuard.cancelForHumanTargetTakeover(targetPid || null);
    this.focusPolicyGuard.cancelForExplicitRaise();
    if (!effectiveTarget) return { ok: true };
    await this.takeoverController.waitForDrain({ timeoutMs: this.bringToFrontDrainTimeoutMs });
    await bringAppToFrontExplicit(effectiveTarget, targetPid);
    this.#pushScopedActionEvent(
      cleanScope,
      {
        type: "activate",
        label: `已置顶原窗口 · ${targetMeta?.appDisplayName || viewState?.appDisplayName || effectiveTarget}`,
        source: "ui",
        targetApp: targetMeta?.bundleId || effectiveTarget,
      },
      { mirrorToGlobal: !cleanScope }
    );
    return { ok: true };
  }

  #preQueueValidateInteract(app, data = {}) {
    const cleanScope = sanitizePreviewScope(data.scopeId || "") || null;
    const scopeRec = cleanScope ? this.#getPreviewScope(cleanScope) : null;
    if (cleanScope && (!scopeRec || !scopeRec.activeApp)) {
      return {
        ok: false,
        statusCode: 409,
        code: "STALE_VIEW",
        error: "当前会话尚未绑定后台窗口，请先选择应用或等待 AI 观察目标后再操作",
      };
    }
    const viewState = scopeRec || this.state;
    const isSame = (t) =>
      cleanScope ? Boolean(scopeRec && this.#isSameAppInScope(t, scopeRec)) : this.#isSameActiveApp(t);
    if (
      cleanScope
        ? !this.#isSameAppInScope(app, scopeRec)
        : data.requireActiveMatch && viewState.activeApp && !isSame(app)
    ) {
      return {
        ok: false,
        statusCode: 409,
        code: "STALE_VIEW",
        error: "Active app changed before interaction; ignored stale target",
      };
    }
    const needsGeometryCheck =
      Boolean(data.frameRef) ||
      data.kind === "click" ||
      (data.kind === "scroll" &&
        (Number.isFinite(Number(data.normX)) || Number.isFinite(Number(data.normY))));
    if (!needsGeometryCheck) {
      return { ok: true };
    }
    if (viewState.streamPaused) {
      return {
        ok: false,
        statusCode: 409,
        code: "STALE_VIEW",
        error: "当前窗口画面已暂停，请等待画面恢复后再操作",
      };
    }
    const curGeom = cleanScope
      ? scopeRec?.targetKey
        ? this.previewStreamManager.getGeometry(scopeRec.targetKey)
        : null
      : this.previewStreamManager.getActiveGeometry();
    if (data.frameRef) {
      const refRes = this.#validateInteractiveFrameRef(data.frameRef, curGeom, null, { scopeRec });
      if (!refRes.ok) {
        this.actionMetrics.recordSameWindowReject(refRes);
      }
      return refRes;
    }
    if (viewState.pinnedWindowId > 0 || curGeom?.readOnly) {
      const rejRes = {
        ok: false,
        statusCode: 409,
        code: curGeom?.readOnly ? "UNPROVEN_SAME_WINDOW" : "STALE_VIEW",
        error: curGeom?.readOnly
          ? "当前窗口处于只读保护状态（尚未证明同窗任意点派发能力）"
          : "显式指定窗口的交互必须携带当前 frameRef",
      };
      this.actionMetrics.recordSameWindowReject(rejRes);
      return rejRes;
    }
    return { ok: true };
  }

  #validateInteractiveFrameRef(frameRef, curGeom, liveWin = null, { scopeRec = null } = {}) {
    const viewState = scopeRec || this.state;
    const val = validateFrameRef(frameRef, curGeom, liveWin);
    if (!val.ok) {
      return {
        ok: false,
        statusCode: val.statusCode || 409,
        code: val.code,
        error: val.message,
      };
    }
    if (frameRef.transport === "h264") {
      const h264Val = this.previewStreamManager.validateH264FrameRef(frameRef, {
        scopeId: scopeRec ? scopeRec.scopeId : null,
      });
      if (!h264Val.ok) {
        return {
          ok: false,
          statusCode: h264Val.statusCode || 409,
          code: h264Val.code,
          error: h264Val.message,
        };
      }
      return { ok: true };
    }
    if (frameRef.transport === "jpeg") {
      const hist = scopeRec ? scopeRec.frameHistory : this.webAdapter.frameHistory;
      const histHit = hist.find((entry) => entry.seq === Number(frameRef.seq));
      if (
        !histHit ||
        histHit.ambiguous === true ||
        (histHit.targetKey && histHit.targetKey !== curGeom.targetKey) ||
        (Number(histHit.geometryRev) > 0 && Number(histHit.geometryRev) !== Number(curGeom.geometryRev)) ||
        (curGeom.windowId > 0 && Number(histHit.windowId) > 0 && Number(histHit.windowId) !== curGeom.windowId) ||
        (viewState.pinnedWindowId > 0 && Number(histHit.windowId) !== viewState.pinnedWindowId)
      ) {
        return {
          ok: false,
          statusCode: 409,
          code: "STALE_VIEW",
          error: "该 JPEG 帧已被淘汰或窗口身份不匹配，请使用最新画面操作",
        };
      }
    }
    return { ok: true };
  }

  async #handleInteract(app, data = {}) {
    const cleanScope = sanitizePreviewScope(data.scopeId || "") || null;
    const scopeRec = cleanScope ? this.#getPreviewScope(cleanScope) : null;
    if (cleanScope && (!scopeRec || !scopeRec.activeApp)) {
      return {
        ok: false,
        statusCode: 409,
        code: "STALE_VIEW",
        error: "当前会话尚未绑定后台窗口，请先选择应用或等待 AI 观察目标后再操作",
        state: this.webAdapter.publicState(cleanScope),
      };
    }
    const viewState = scopeRec || this.state;
    const isSame = (t) =>
      cleanScope ? Boolean(scopeRec && this.#isSameAppInScope(t, scopeRec)) : this.#isSameActiveApp(t);
    const getCurGeom = () =>
      cleanScope
        ? scopeRec?.targetKey
          ? this.previewStreamManager.getGeometry(scopeRec.targetKey)
          : null
        : this.previewStreamManager.getActiveGeometry();
    if (
      cleanScope
        ? !this.#isSameAppInScope(app, scopeRec)
        : data.requireActiveMatch && viewState.activeApp && !isSame(app)
    ) {
      const err = new Error("Active app changed before interaction; ignored stale target");
      err.statusCode = 409;
      throw err;
    }
    viewState.lastActivityAt = Date.now();

    const metaPre = this.registry.getMeta(app);
    const claim = buildUiInteractionPauseClaim(app, data);
    this.takeoverController.requestPause({
      reason: "ui_interact",
      source: "ui",
      rule: claim.rule,
      label: claim.label,
      intentId: typeof data.intentId === "string" ? data.intentId : null,
      targetApp: metaPre?.bundleId || app,
      targetPid: metaPre?.pid || (isSame(app) ? viewState.pid : null),
      transfersFocusToTarget: false,
    });

    const drained = await this.takeoverController.waitForDrain({
      timeoutMs: this.interactDrainTimeoutMs,
    });
    if (!drained || this.takeoverController.nativeWriteUnknownLock) {
      return {
        ok: false,
        error: "AI 在途原生输入尚未排空确认，已暂缓本次手动操作以防事件交错。",
        state: this.webAdapter.publicState(cleanScope),
      };
    }

    const check = await this.#checkAppRunning(this.actionPeer, app);
    if (check.running === false) {
      if (this.#isSameActiveApp(app)) {
        this.#detachExitedActiveApp(check.apps?.filter((a) => a.isRunning));
      } else {
        this.#detachExitedAppFromScopes(app);
      }
      return {
        ok: false,
        error: "目标应用已退出",
        state: this.webAdapter.publicState(cleanScope),
      };
    }

    // Post-drain, pre-dispatch same-window + frameRef + live window verification (zero writes on failure)
    const enforceGeom =
      Boolean(data.frameRef) ||
      viewState.pinnedWindowId > 0 ||
      Boolean(getCurGeom()?.readOnly);
    let validatedGeom = null;
    if (
      enforceGeom &&
      (data.kind === "click" ||
        (data.kind === "scroll" &&
          (data.frameRef || Number.isFinite(Number(data.normX)) || viewState.pinnedWindowId > 0)) ||
        data.frameRef)
    ) {
      if (viewState.streamPaused) {
        return {
          ok: false,
          statusCode: 409,
          code: "STALE_VIEW",
          error: "画面已暂停，操作未派发",
          state: this.webAdapter.publicState(cleanScope),
        };
      }
      const curGeom = getCurGeom();
      let liveWin = null;
      if (this.desktopHelperClient?.available && curGeom?.pid > 0 && curGeom?.windowId > 0) {
        const wins = await this.desktopHelperClient.listWindows(curGeom.pid).catch(() => null);
        liveWin = Array.isArray(wins)
          ? wins.find((w) => Number(w.windowId) === curGeom.windowId) || null
          : null;
        if (!liveWin) {
          await this.#refreshActivePreviewGeometry({
            app,
            windows: Array.isArray(wins) ? wins : [],
            allowHelperQuery: false,
            selectAsActive: !scopeRec,
            scopeRec,
          }).catch(() => {});
          return {
            ok: false,
            statusCode: 409,
            code: "STALE_VIEW",
            error: "目标窗口已关闭或无法验证，旧画面操作已取消",
            state: this.webAdapter.publicState(cleanScope),
          };
        }
        let freshProcToken = liveWin.processToken || null;
        if (!freshProcToken && typeof this.runningAppIdentityFn === "function") {
          const freshId = await this.runningAppIdentityFn(app, { axBridge: this.axBridge }).catch(
            () => null
          );
          if (freshId?.pid === curGeom.pid && freshId?.processToken) {
            freshProcToken = freshId.processToken;
          }
        }
        if (freshProcToken) {
          liveWin = { ...liveWin, processToken: freshProcToken };
        }
      }
      if (data.frameRef) {
        const val = this.#validateInteractiveFrameRef(data.frameRef, curGeom, liveWin, { scopeRec });
        if (!val.ok) {
          this.actionMetrics.recordSameWindowReject(val);
          await this.#refreshActivePreviewGeometry({
            app,
            allowHelperQuery: false,
            selectAsActive: !scopeRec,
            scopeRec,
          }).catch(() => {});
          return {
            ok: false,
            statusCode: val.statusCode || 409,
            code: val.code,
            error: val.error,
            state: this.webAdapter.publicState(cleanScope),
          };
        }
        validatedGeom = curGeom;
      } else if (!curGeom || curGeom.readOnly || viewState.pinnedWindowId > 0) {
        if (curGeom?.readOnly) {
          this.actionMetrics.recordSameWindowReject(true);
        }
        return {
          ok: false,
          statusCode: 409,
          code: curGeom?.readOnly ? "UNPROVEN_SAME_WINDOW" : "STALE_VIEW",
          error: "当前窗口缺少同窗派发证明或帧引用，操作已拦截",
          state: this.webAdapter.publicState(cleanScope),
        };
      }
    }

    const uiOp = this.takeoverController.admit({
      name: `ui:${data.kind || "interact"}`,
      isAi: false,
      isMutating: true,
    });
    let focusScope = null;
    let delegatedToToolCall = false;
    let interactTouchedOs = false;

    try {
      focusScope = await this.focusPolicyGuard.beginGuard(app);
      const uiCallOpts = {
        source: "ui",
        focusScopeOverride: focusScope,
        operation: uiOp,
        previewScope: cleanScope,
      };
      const keyboardCallOpts = validatedGeom?.windowId > 0
        ? {
            ...uiCallOpts,
            windowDelivery: {
              pinned: true,
              windowId: validatedGeom.windowId,
              requiredWindowId: validatedGeom.windowId,
              processToken: validatedGeom.processToken || null,
            },
          }
        : uiCallOpts;
      const formatUiCallResult = (callRes, includeState = false) => ({
        ok: !callRes?.isError,
        ...(callRes?.code ? { code: callRes.code } : {}),
        ...(callRes?.fatal ? { fatal: true } : {}),
        ...(callRes?.deliveryState ? { deliveryState: callRes.deliveryState } : {}),
        ...(callRes?.securityPrompt ? { securityPrompt: callRes.securityPrompt } : {}),
        error: callRes?.isError ? extractResultText(callRes) : null,
        ...(includeState ? { state: this.webAdapter.publicState(cleanScope) } : {}),
      });
      if (data.kind === "click") {
        const normX = Number(data.normX);
        const normY = Number(data.normY);
        if (
          !Number.isFinite(normX) ||
          !Number.isFinite(normY) ||
          normX < 0 ||
          normX > 1 ||
          normY < 0 ||
          normY > 1
        ) {
          return {
            ok: false,
            error: "Invalid click coordinates",
            state: this.webAdapter.publicState(cleanScope),
          };
        }

        const activeGeom = validatedGeom || (!viewState.pinnedWindowId ? getCurGeom() : null);
        if (activeGeom?.windowBoundsPt && activeGeom?.previewContentRectPt && !activeGeom.readOnly) {
          const winPt = mapToWindowPoint({ normX, normY }, activeGeom);
          if (!winPt) {
            return {
              ok: false,
              statusCode: 409,
              code: "STALE_VIEW",
              error: "Unable to project click coordinates onto target window",
              state: this.webAdapter.publicState(cleanScope),
            };
          }
          if (activeGeom.deliveryRoute === "window_post") {
            delegatedToToolCall = true;
            const callRes = await this.#executeToolCallUnlocked(
              "click",
              {
                app,
                x: Math.round(winPt.x),
                y: Math.round(winPt.y),
                mouse_button: data.button || "left",
                click_count: data.clickCount || 1,
              },
              {
                ...uiCallOpts,
                windowDelivery: {
                  route: "window_post",
                  pid: activeGeom.pid,
                  windowId: activeGeom.windowId,
                  pinned: Boolean(viewState.pinnedWindowId > 0),
                  requiredWindowId:
                    viewState.pinnedWindowId > 0
                      ? viewState.pinnedWindowId
                      : activeGeom.windowId > 0
                        ? activeGeom.windowId
                        : null,
                  windowBoundsPt: activeGeom.windowBoundsPt,
                  expectedWindowSize: {
                    width: activeGeom.windowBoundsPt.width,
                    height: activeGeom.windowBoundsPt.height,
                  },
                  localPoint: { x: winPt.x, y: winPt.y },
                  allowAppPostFallback:
                    viewState.pinnedWindowId > 0 ? false : activeGeom.allowAppPostFallback,
                  normX,
                  normY,
                  targetKey: activeGeom.targetKey,
                },
              }
            );
            return formatUiCallResult(callRes, true);
          }
          if (activeGeom.deliveryRoute === "ocu_pixel") {
            let meta = this.registry.getMeta(app);
            let geomForPixel = activeGeom;
            if (!meta?.actionHasScreenshot || !geomForPixel.actionPixelSize) {
              interactTouchedOs = true;
              const prepRes = await this.#safeGetAppState(
                this.actionPeer,
                { app, include_ax: true, include_screenshot: true, max_tree_nodes: 120 },
                {
                  updateActiveApp: isSame(app) || !viewState.activeApp,
                  allowLaunch: false,
                  preservePinnedWindow: true,
                  operation: uiOp,
                  previewScope: cleanScope,
                  scopeOnly: Boolean(scopeRec),
                }
              );
              await focusScope.enforce("interact_prep");
              if (prepRes?.isError) {
                return {
                  ok: false,
                  error: extractResultText(prepRes),
                  state: this.webAdapter.publicState(cleanScope),
                };
              }
              meta = this.registry.getMeta(app);
              geomForPixel = getCurGeom();
              const boundsStillMatch = Boolean(
                !geomForPixel?.windowBoundsPt ||
                  !activeGeom.windowBoundsPt ||
                  rectsEqualPt(geomForPixel.windowBoundsPt, activeGeom.windowBoundsPt, 4)
              );
              if (
                !geomForPixel ||
                geomForPixel.readOnly ||
                geomForPixel.deliveryRoute !== "ocu_pixel" ||
                geomForPixel.windowId !== activeGeom.windowId ||
                (activeGeom.targetKey && geomForPixel.targetKey !== activeGeom.targetKey) ||
                !boundsStillMatch
              ) {
                this.actionMetrics.recordSameWindowReject(true);
                return {
                  ok: false,
                  statusCode: 409,
                  code: "UNPROVEN_SAME_WINDOW",
                  reason: geomForPixel?.readOnlyReason || "unproven_same_window",
                  error: "OCU 动作截图与当前视频窗口几何不匹配或处于只读保护，已拦截点击",
                  state: this.webAdapter.publicState(cleanScope),
                };
              }
            }
            const px = mapToActionPixel(winPt, geomForPixel);
            if (!px) {
              this.actionMetrics.recordSameWindowReject(true);
              return {
                ok: false,
                statusCode: 409,
                code: "UNPROVEN_SAME_WINDOW",
                error: "OCU 动作截图与当前视频窗口几何不匹配，已拦截点击",
                state: this.webAdapter.publicState(cleanScope),
              };
            }
            delegatedToToolCall = true;
            const callRes = await this.#executeToolCallUnlocked(
              "click",
              {
                app,
                x: px.x,
                y: px.y,
                click_method: "sky_click",
                mouse_button: data.button || "left",
                click_count: data.clickCount || 1,
              },
              {
                ...uiCallOpts,
                windowDelivery: {
                  route: "ocu_pixel",
                  localPoint: { x: winPt.x, y: winPt.y },
                  windowId: geomForPixel.windowId,
                  pinned: Boolean(viewState.pinnedWindowId > 0),
                  requiredWindowId:
                    viewState.pinnedWindowId > 0
                      ? viewState.pinnedWindowId
                      : geomForPixel.windowId > 0
                        ? geomForPixel.windowId
                        : null,
                  windowBoundsPt: geomForPixel.windowBoundsPt,
                  normX,
                  normY,
                  targetKey: geomForPixel.targetKey,
                },
              }
            );
            return formatUiCallResult(callRes, true);
          }
          this.actionMetrics.recordSameWindowReject(true);
          return {
            ok: false,
            statusCode: 409,
            code: "UNPROVEN_SAME_WINDOW",
            error: "无法证明任意点点击落入同窗，已阻止操作",
            state: this.webAdapter.publicState(cleanScope),
          };
        }

        // App-following compatibility fallback when no full PreviewGeometry exists (legacy callers without frameRef)
        let meta = this.registry.getMeta(app);
        const dimsOutOfSync =
          viewState.videoTransport === "jpeg" &&
          !viewState.pinnedWindowId &&
          isSame(app) &&
          viewState.frameWidth > 0 &&
          (meta?.actionFrameWidth !== viewState.frameWidth ||
            meta?.actionFrameHeight !== viewState.frameHeight);
        if (!meta?.actionHasScreenshot || !meta?.actionFrameWidth || dimsOutOfSync) {
          interactTouchedOs = true;
          const prepRes = await this.#safeGetAppState(
            this.actionPeer,
            { app, include_ax: true, include_screenshot: true, max_tree_nodes: 120 },
            {
              updateActiveApp: isSame(app) || !viewState.activeApp,
              allowLaunch: false,
              operation: uiOp,
              previewScope: cleanScope,
              scopeOnly: Boolean(scopeRec),
            }
          );
          await focusScope.enforce("interact_prep");
          if (prepRes?.isError) {
            return {
              ok: false,
              error: extractResultText(prepRes),
              state: this.webAdapter.publicState(cleanScope),
            };
          }
          meta = this.registry.getMeta(app);
        }
        const refWidth = meta?.actionFrameWidth || viewState.frameWidth || 1280;
        const refHeight = meta?.actionFrameHeight || viewState.frameHeight || 800;
        const x = Math.round(normX * refWidth);
        const y = Math.round(normY * refHeight);
        delegatedToToolCall = true;
        const callRes = await this.#executeToolCallUnlocked(
          "click",
          {
            app,
            x,
            y,
            mouse_button: data.button || "left",
            click_count: data.clickCount || 1,
          },
          uiCallOpts
        );
        return formatUiCallResult(callRes, true);
      }

      if (data.kind === "scroll") {
        const activeGeom = validatedGeom || (!viewState.pinnedWindowId ? getCurGeom() : null);
        const hasNorm = Number.isFinite(Number(data.normX)) && Number.isFinite(Number(data.normY));
        const scrollWinPt =
          hasNorm && activeGeom?.windowBoundsPt && activeGeom?.previewContentRectPt
            ? mapToWindowPoint({ normX: Number(data.normX), normY: Number(data.normY) }, activeGeom)
            : null;
        if (activeGeom?.deliveryRoute === "window_post" && (viewState.pinnedWindowId > 0 || scrollWinPt)) {
          delegatedToToolCall = true;
          const callRes = await this.#executeToolCallUnlocked(
            "scroll",
            {
              app,
              element_index: "0",
              direction: data.direction || "down",
              pages: Math.max(0.08, Math.min(3, Number(data.pages) || 0.35)),
            },
            {
              ...uiCallOpts,
              windowDelivery: {
                route: "window_post",
                pid: activeGeom.pid,
                windowId: activeGeom.windowId,
                pinned: Boolean(viewState.pinnedWindowId > 0),
                requiredWindowId:
                  viewState.pinnedWindowId > 0
                    ? viewState.pinnedWindowId
                    : activeGeom.windowId > 0
                      ? activeGeom.windowId
                      : null,
                windowBoundsPt: activeGeom.windowBoundsPt,
                localPoint: scrollWinPt ? { x: scrollWinPt.x, y: scrollWinPt.y } : null,
                allowAppPostFallback:
                  viewState.pinnedWindowId > 0 ? false : activeGeom.allowAppPostFallback,
              },
            }
          );
          return formatUiCallResult(callRes, true);
        }

        const meta = this.registry.getMeta(app);
        if (!meta?.actionHasAx || !meta?.elements?.has("0")) {
          interactTouchedOs = true;
          const prepRes = await this.#safeGetAppState(
            this.actionPeer,
            { app, include_ax: true, include_screenshot: true, max_tree_nodes: 80 },
            {
              updateActiveApp: false,
              allowLaunch: false,
              operation: uiOp,
              previewScope: cleanScope,
              scopeOnly: Boolean(scopeRec),
            }
          );
          await focusScope.enforce("interact_prep");
          if (prepRes?.isError) {
            return { ok: false, error: extractResultText(prepRes) };
          }
        }
        delegatedToToolCall = true;
        const callRes = await this.#executeToolCallUnlocked(
          "scroll",
          {
            app,
            element_index: "0",
            direction: data.direction || "down",
            pages: Math.max(0.08, Math.min(3, Number(data.pages) || 0.35)),
          },
          uiCallOpts
        );
        return formatUiCallResult(callRes, false);
      }

      if (data.kind === "type_text") {
        delegatedToToolCall = true;
        const callRes = await this.#executeToolCallUnlocked(
          "type_text",
          { app, text: String(data.text || "") },
          keyboardCallOpts
        );
        return formatUiCallResult(callRes, false);
      }

      if (data.kind === "press_key") {
        delegatedToToolCall = true;
        const callRes = await this.#executeToolCallUnlocked(
          "press_key",
          { app, key: String(data.key || "") },
          keyboardCallOpts
        );
        return formatUiCallResult(callRes, false);
      }

      throw new Error(`Unsupported interaction kind: ${data.kind}`);
    } finally {
      this.takeoverController.clearOperation(uiOp);
      if (!delegatedToToolCall && interactTouchedOs) {
        try {
          const stolen = await focusScope.enforce("interact_prep");
          focusScope.finish("interact_prep", { alreadyRecorded: Boolean(stolen) });
        } catch {}
      }
    }
  }

  async #processQueryResult(
    app,
    rawRes,
    {
      queryPid = null,
      queryToken = null,
      resolvedQueryApp = null,
      updateActiveSnapshot = true,
      previewScope = null,
      wakeSkippedReason = null,
    } = {}
  ) {
    let res = rawRes;
    let parsed = null;
    let merged = null;
    if (!res?.isError && Array.isArray(res?.content)) {
      try {
        parsed = JSON.parse(extractResultText(res));
        if (Array.isArray(parsed?.matches)) {
          let redactedAny = false;
          parsed.matches = parsed.matches.map((m) => {
            if (!m || typeof m !== "object") return m;
            if (!isSecureTextRole(m.role) && !isSecureTextRole(m.subrole)) return m;
            redactedAny = true;
            const safeMatch = { ...m };
            for (const [k, v] of Object.entries(safeMatch)) {
              if (
                k === "index" ||
                k === "role" ||
                k === "subrole" ||
                k === "identifier" ||
                k === "enabled" ||
                k === "focused" ||
                k === "bounds" ||
                k === "frame" ||
                k === "actions" ||
                k === "secondary_actions"
              ) {
                continue;
              }
              if (k === "value") {
                safeMatch[k] = "[redacted]";
              } else if (typeof v === "string") {
                safeMatch[k] = null;
              }
            }
            return safeMatch;
          });
          merged = await this.registry.ingestQueryMatches(app, parsed, {
            queryPid,
            queryToken,
            resolvedQueryApp,
          });
          const nonAliasElements =
            merged.elements instanceof Map
              ? new Map(
                  Array.from(merged.elements.entries()).filter(
                    ([idx]) => !(Number(idx) >= 1_000_000)
                  )
                )
              : null;
          const allNativeQueryAliases =
            parsed.matches.length === 0 ||
            parsed.matches.every((m) => Number(m?.index) >= 1_000_000);
          if (!allNativeQueryAliases && nonAliasElements && nonAliasElements.size > 0) {
            this.registry.bindSnapshotHandles({ ...merged, elements: nonAliasElements });
          }
          if (merged.snapshotId) {
            parsed.snapshot_id = merged.snapshotId;
            if (merged.windowTitle && !parsed.window_title) {
              parsed.window_title = merged.windowTitle;
            }
            if (
              updateActiveSnapshot &&
              (this.#isSameActiveApp(merged.bundleId || app) || !this.state.activeApp)
            ) {
              this.state.activeSnapshotId = merged.snapshotId;
            }
            const cleanScope = sanitizePreviewScope(previewScope || "") || null;
            if (updateActiveSnapshot && cleanScope) {
              const scopeRec = this.#getOrCreatePreviewScope(cleanScope);
              if (this.#isSameAppInScope(merged.bundleId || app, scopeRec) || !scopeRec.activeApp) {
                scopeRec.activeSnapshotId = merged.snapshotId;
                scopeRec.updatedAt = Date.now();
              }
            }
          }
          if (wakeSkippedReason) {
            parsed.renderer_wake_skipped = wakeSkippedReason;
          }
          if (merged.snapshotId || redactedAny || wakeSkippedReason) {
            const newContent = res.content.map((item) => ({ ...item }));
            const txtIdx = newContent.findIndex((c) => c?.type === "text");
            if (txtIdx >= 0) {
              newContent[txtIdx].text = JSON.stringify(parsed);
              res = { ...res, content: newContent };
            }
          }
          if (updateActiveSnapshot) {
            const cleanScope = sanitizePreviewScope(previewScope || "") || null;
            if (cleanScope) {
              this.webAdapter.broadcastState(cleanScope);
            }
            this.webAdapter.broadcastState(null);
          }
        }
      } catch {}
    }
    return { result: res, parsed, merged };
  }


  async getToolsList({ host = "antigravity" } = {}) {
    if (!this.cachedTools) {
      const raw = await this.actionPeer.listTools();
      const tools = Array.isArray(raw?.tools)
        ? raw.tools
            .filter((tool) => tool?.name !== "verify_state" && tool?.name !== "ocr_window")
            .map((tool) => {
            if (!tool || typeof tool.description !== "string") return tool;
            let desc = tool.description;
            if (
              (tool.name === "get_app_state" || tool.name === "list_apps") &&
              !desc.includes(SIDECAR_PILL_MARKDOWN)
            ) {
              desc = `${desc}${SIDECAR_TOOL_NOTE}`;
            }
            if (
              (tool.name === "get_app_state" || tool.name === "query") &&
              !desc.includes("@sN:index")
            ) {
              desc = `${desc}${SIDECAR_REF_TOOL_NOTE}`;
            }

            let nextSchema = tool.inputSchema;
            if (
              (tool.name === "get_app_state" || tool.name === "query") &&
              tool.inputSchema?.properties &&
              (!tool.inputSchema.properties.allow_launch || !tool.inputSchema.properties.allow_renderer_wake)
            ) {
              nextSchema = {
                ...tool.inputSchema,
                properties: {
                  ...tool.inputSchema.properties,
                  ...(tool.inputSchema.properties.allow_launch
                    ? {}
                    : {
                        allow_launch: {
                          type: "boolean",
                          default: false,
                          description:
                            tool.name === "query"
                              ? "Launch the target app in the background if it is not running. Defaults to false (only queries already-running apps)."
                              : "Launch the target app in the background if it is not running. Defaults to false (read-only observation).",
                        },
                      }),
                  ...(tool.inputSchema.properties.allow_renderer_wake
                    ? {}
                    : {
                        allow_renderer_wake: {
                          type: "boolean",
                          default: true,
                          description:
                            tool.name === "query"
                              ? "Allow one-time AXManualAccessibility wake per process generation for Chromium/Electron apps. Pass false for strictly read-only queries."
                              : "Allow one-time AXManualAccessibility wake per process generation for Chromium/Electron apps. Pass false for strictly read-only observation.",
                        },
                      }),
                },
              };
            } else if (
              tool.name === "click" &&
              Array.isArray(tool.inputSchema?.properties?.click_method?.enum) &&
              (!tool.inputSchema.properties.click_method.enum.includes("window_post") ||
                tool.inputSchema.properties.click_method.enum.includes("global"))
            ) {
              const cm = tool.inputSchema.properties.click_method;
              const filtered = cm.enum.filter((v) => v !== "global");
              const nextEnum = filtered.includes("window_post")
                ? filtered
                : [...filtered, "window_post"];
              nextSchema = {
                ...tool.inputSchema,
                properties: {
                  ...tool.inputSchema.properties,
                  click_method: {
                    ...cm,
                    enum: nextEnum,
                  },
                },
              };
            } else if (
              (tool.name === "press_key" || tool.name === "type_text") &&
              Array.isArray(tool.inputSchema?.properties?.key_method?.enum) &&
              (!tool.inputSchema.properties.key_method.enum.includes("window_key") ||
                tool.inputSchema.properties.key_method.enum.includes("global"))
            ) {
              const km = tool.inputSchema.properties.key_method;
              const filtered = km.enum.filter((v) => v !== "global");
              const nextEnum = filtered.includes("window_key")
                ? filtered
                : [...filtered, "window_key"];
              nextSchema = {
                ...tool.inputSchema,
                properties: {
                  ...tool.inputSchema.properties,
                  key_method: {
                    ...km,
                    enum: nextEnum,
                  },
                },
              };
            }

            if (desc === tool.description && nextSchema === tool.inputSchema) return tool;
            return {
              ...tool,
              description: desc,
              ...(nextSchema !== tool.inputSchema ? { inputSchema: nextSchema } : {}),
            };
          })
        : [];
      if (!tools.some((t) => t?.name === "act")) {
        tools.push({
          name: "act",
          description:
            "Atomically locate a UI target (with optional background reveal scrolling), deduplicate nested matches, click its interactive control/card once in the background, and verify an explicit semantic postcondition (`expect`).",
          inputSchema: {
            type: "object",
            additionalProperties: false,
            required: ["app", "target", "expect"],
            properties: {
              app: { type: "string", description: "Target application name or bundle ID." },
              window_id: { type: "number", description: "Optional explicit CGWindowNumber to pin." },
              target: {
                type: "object",
                additionalProperties: false,
                properties: {
                  text: { type: "string" },
                  role: { type: "string" },
                  exact: { type: "boolean" },
                },
              },
              click_count: { type: "integer", minimum: 1, maximum: 3 },
              mouse_button: { type: "string", enum: ["left", "right", "middle"] },
              reveal: {
                type: "object",
                additionalProperties: false,
                properties: {
                  direction: { type: "string", enum: ["down", "up", "left", "right"] },
                  max_scroll_steps: { type: "integer", minimum: 0, maximum: 10 },
                  pages_per_step: { type: "number", minimum: 0.15, maximum: 1.5 },
                },
              },
              expect: {
                type: "object",
                additionalProperties: false,
                properties: {
                  any_text: { type: "array", items: { type: "string" } },
                  all_text: { type: "array", items: { type: "string" } },
                  text_disappears: { type: "array", items: { type: "string" } },
                  window_title_contains: { type: "string" },
                },
              },
              timeout_ms: { type: "integer", minimum: 40, maximum: 25000 },
            },
          },
        });
      }
      if (!tools.some((t) => t?.name === "invoke_menu")) {
        tools.push({
          name: "invoke_menu",
          description:
            "Invoke a native macOS menu bar item in the target app's focused window via live AXPress without opening menus, raising windows, or falling back to hotkeys.",
          inputSchema: {
            type: "object",
            additionalProperties: false,
            required: ["app", "window_id", "path"],
            properties: {
              app: { type: "string", description: "Target application name or bundle ID." },
              window_id: {
                type: "integer",
                minimum: 1,
                description: "Target CGWindowNumber; must match the app's live AXFocusedWindow.",
              },
              path: {
                type: "array",
                minItems: 2,
                maxItems: 6,
                items: { type: "string", minLength: 1 },
                description: "Exact menu path segments from menu bar down to the AXMenuItem leaf.",
              },
            },
          },
        });
      }
      tools.push(VERIFY_STATE_MCP_TOOL, OCR_WINDOW_MCP_TOOL);
      this.cachedTools = { ...(raw || {}), tools };
    }
    if (isLocalHttpPreviewHost(host)) {
      return {
        ...this.cachedTools,
        tools: (this.cachedTools.tools || []).map((tool) => {
          if (!tool || typeof tool.description !== "string" || !tool.description.includes(SIDECAR_TOOL_NOTE)) {
            return tool;
          }
          return {
            ...tool,
            description: tool.description.replace(SIDECAR_TOOL_NOTE, T3_SIDECAR_TOOL_NOTE),
          };
        }),
      };
    }
    return this.cachedTools;
  }

  #handleSocketConnection(conn) {
    if (this.#closing) {
      try {
        conn.destroy();
      } catch {}
      return;
    }
    this.socketClients.add(conn);
    const connAbort = new AbortController();
    const connCtx = {
      sessionId: `conn-${this.#nextConnSeq++}`,
      boundClientSessionIds: new Set(),
      connAbort,
      inFlightRequests: new Map(),
      cancelledRequestIds: new Set(),
    };
    const cleanupConn = (reason) => {
      if (!connAbort.signal.aborted) connAbort.abort(new Error(reason));
      for (const ctrl of connCtx.inFlightRequests.values()) {
        if (!ctrl.signal.aborted) ctrl.abort(new Error(reason));
      }
      connCtx.inFlightRequests.clear();
      void this.replManager?.closeSession?.(connCtx.sessionId)?.catch?.(() => {});
      for (const csid of connCtx.boundClientSessionIds) {
        void this.replManager?.disconnectClientSession?.(csid)?.catch?.(() => {});
      }
      connCtx.boundClientSessionIds.clear();
      this.socketClients.delete(conn);
    };
    conn.setEncoding("utf8");
    let buf = "";
    let bufBytes = 0;
    let scanOffset = 0;

    conn.on("error", () => {
      cleanupConn("socket_error");
      conn.destroy();
    });

    conn.on("close", () => {
      cleanupConn("socket_closed");
    });

    conn.on("data", (chunk) => {
      const strChunk = String(chunk);
      buf += strChunk;
      bufBytes += Buffer.byteLength(strChunk, "utf8");
      if (bufBytes > MAX_LINE_BUFFER_BYTES) {
        conn.destroy();
        return;
      }
      for (;;) {
        const nl = buf.indexOf("\n", scanOffset);
        if (nl < 0) {
          scanOffset = buf.length;
          break;
        }
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        scanOffset = 0;
        bufBytes = buf.length ? Buffer.byteLength(buf, "utf8") : 0;
        if (!line) continue;
        void this.#dispatchBrokerRpc(conn, line, connCtx);
      }
    });
  }

  async #dispatchBrokerRpc(conn, rawLine, connCtx) {
    let msg;
    try {
      msg = JSON.parse(rawLine);
    } catch {
      if (!conn.destroyed && conn.writable) {
        try {
          conn.write(
            `${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } })}\n`
          );
        } catch {
          conn.destroy();
        }
      }
      return;
    }
    if (!msg || typeof msg !== "object" || Array.isArray(msg) || typeof msg.method !== "string") {
      const errId =
        msg && typeof msg === "object" && !Array.isArray(msg) && msg.id !== undefined ? msg.id : null;
      if (!conn.destroyed && conn.writable) {
        try {
          conn.write(
            `${JSON.stringify({ jsonrpc: "2.0", id: errId, error: { code: -32600, message: "Invalid Request" } })}\n`
          );
        } catch {
          conn.destroy();
        }
      }
      return;
    }
    const { id, method } = msg;
    const params = msg.params && typeof msg.params === "object" && !Array.isArray(msg.params) ? msg.params : {};
    const reply = (payload) => {
      if (id === undefined) return;
      if (!conn.destroyed && conn.writable) {
        try {
          conn.write(`${JSON.stringify({ jsonrpc: "2.0", id, ...payload })}\n`);
        } catch {
          conn.destroy();
        }
      }
    };

    if (method === "rpc/cancel") {
      const targetReqId = params?.requestId;
      if (targetReqId !== undefined && targetReqId !== null) {
        const key = String(targetReqId);
        const targetCtrl = connCtx.inFlightRequests.get(key);
        if (targetCtrl) {
          if (!targetCtrl.signal.aborted) {
            targetCtrl.abort(new Error("rpc/cancel"));
          }
        } else {
          if (connCtx.cancelledRequestIds.size >= 256) connCtx.cancelledRequestIds.clear();
          connCtx.cancelledRequestIds.add(key);
        }
      }
      if (id !== undefined) {
        reply({ result: { ok: true } });
      }
      return;
    }

    if (id === undefined) {
      return;
    }

    const reqAbort = new AbortController();
    const reqKey = String(id);
    const onConnAbort = () => {
      if (!reqAbort.signal.aborted) {
        reqAbort.abort(connCtx.connAbort.signal.reason || new Error("socket_closed"));
      }
    };
    if (connCtx.connAbort.signal.aborted) {
      reqAbort.abort(connCtx.connAbort.signal.reason || new Error("socket_closed"));
    } else if (connCtx.cancelledRequestIds.delete(reqKey)) {
      reqAbort.abort(new Error("rpc/cancel"));
    } else {
      connCtx.connAbort.signal.addEventListener("abort", onConnAbort, { once: true });
    }
    connCtx.inFlightRequests.set(reqKey, reqAbort);

    try {
      if (method === "ping") {
        reply({ result: { ok: true, pid: process.pid, brokerBootId: this.brokerBootId } });
        return;
      }
      if (method === "tools/list") {
        const result = await this.getToolsList({ host: params?.host });
        reply({ result });
        return;
      }
      const resolveRpcScope = (rpcParams) => {
        if (
          rpcParams &&
          Object.prototype.hasOwnProperty.call(rpcParams, "previewScope") &&
          rpcParams.previewScope !== undefined
        ) {
          const cleanExplicit =
            typeof rpcParams.previewScope === "string"
              ? sanitizePreviewScope(rpcParams.previewScope)
              : "";
          if (!cleanExplicit) {
            return { invalid: true, scope: null };
          }
          return { invalid: false, scope: cleanExplicit };
        }
        return {
          invalid: false,
          scope: sanitizePreviewScope(rpcParams?.clientSessionId || "") || null,
        };
      };
      if (method === "sidecar/info") {
        const scoped = resolveRpcScope(params);
        if (scoped.invalid) {
          reply({ error: { code: -32602, message: "Invalid previewScope" } });
          return;
        }
        const probePermissions = params?.probePermissions === true;
        let permissionsReport = null;
        if (probePermissions) {
          if (
            this.desktopHelperClient?.available &&
            typeof this.desktopHelperClient.probe === "function"
          ) {
            await this.desktopHelperClient.probe().catch(() => null);
          }
          await this.#refreshPermissionsQuietly().catch(() => {});
          permissionsReport = await this.getPermissionsReport().catch(() => null);
        }
        const helperDiag =
          typeof this.desktopHelperClient?.getDiagnostics === "function"
            ? this.desktopHelperClient.getDiagnostics()
            : null;
        const helperPath = helperDiag?.appPath ?? this.desktopHelperClient?.appPath ?? null;
        const helperConnected = Boolean(
          helperDiag?.available ?? this.desktopHelperClient?.available ?? false
        );
        reply({
          result: {
            webPort: this.webAdapter?.webPort || this.webPort || 0,
            uiToken: this.uiToken || "",
            brokerBootId: this.brokerBootId,
            brokerPid: process.pid,
            runtimeDir: this.runtimeIdentity.runtimeDir,
            packageVersion: this.runtimeIdentity.packageVersion,
            runtimeFingerprint: this.runtimeIdentity.runtimeFingerprint,
            helperPath,
            helperConnected,
            ...(scoped.scope ? { previewScope: scoped.scope } : {}),
            ...(permissionsReport ? { permissionsReport } : {}),
          },
        });
        return;
      }
      if (method === "tools/call") {
        const scoped = resolveRpcScope(params);
        if (scoped.invalid) {
          reply({ error: { code: -32602, message: "Invalid previewScope" } });
          return;
        }
        const rpcSource = params?.source === "ai-repl" ? "ai-repl" : "ai";
        const result = await this.executeToolCall(params?.name, params?.arguments || {}, {
          source: rpcSource,
          signal: reqAbort.signal,
          previewScope: scoped.scope,
          coordinateSession: connCtx,
        });
        if (!reqAbort.signal.aborted) {
          reply({ result });
        }
        return;
      }
      if (method === "state/ocr") {
        if (resolveRpcScope(params).invalid) {
          reply({ error: { code: -32602, message: "Invalid previewScope" } });
          return;
        }
        const result = params?.source === "ai-repl"
          ? await this.replManager.ocr(params.arguments, { signal: reqAbort.signal })
          : await this.executeToolCall("ocr_window", params?.arguments, { signal: reqAbort.signal });
        if (!reqAbort.signal.aborted) reply({ result });
        return;
      }
      if (method === "state/verify") {
        const scoped = resolveRpcScope(params);
        if (scoped.invalid) {
          reply({ error: { code: -32602, message: "Invalid previewScope" } });
          return;
        }
        const rpcSource = params?.source === "ai-repl" ? "ai-repl" : "ai";
        const result = await this.executeVerifyState(
          params?.arguments !== undefined ? params.arguments : {},
          {
            source: rpcSource,
            signal: reqAbort.signal,
          }
        );
        if (!reqAbort.signal.aborted) {
          reply({ result });
        }
        return;
      }
      if (method === "state/get") {
        const scoped = resolveRpcScope(params);
        if (scoped.invalid) {
          reply({ error: { code: -32602, message: "Invalid previewScope" } });
          return;
        }
        reply({
          result: scoped.scope
            ? this.#publicStateForScope(scoped.scope)
            : this.webAdapter.publicState(null),
        });
        return;
      }
      if (method === "repl/tools") {
        reply({ result: this.replManager.getToolDefinitions({ host: params?.host }) });
        return;
      }
      if (method === "repl/run") {
        const scoped = resolveRpcScope(params);
        if (scoped.invalid) {
          reply({ error: { code: -32602, message: "Invalid previewScope" } });
          return;
        }
        const replSid =
          typeof params?.clientSessionId === "string" && params.clientSessionId.trim()
            ? params.clientSessionId.trim()
            : connCtx.sessionId;
        if (replSid !== connCtx.sessionId) {
          connCtx.boundClientSessionIds.add(replSid);
        }
        const result = await this.replManager.run(replSid, params || {}, {
          signal: reqAbort.signal,
          previewScope: scoped.scope,
        });
        if (!reqAbort.signal.aborted) {
          reply({ result });
        }
        return;
      }
      if (method === "repl/reset") {
        const replSid =
          typeof params?.clientSessionId === "string" && params.clientSessionId.trim()
            ? params.clientSessionId.trim()
            : connCtx.sessionId;
        if (replSid !== connCtx.sessionId) {
          connCtx.boundClientSessionIds.add(replSid);
        }
        const result = await this.replManager.reset(replSid);
        if (!reqAbort.signal.aborted) {
          reply({ result });
        }
        return;
      }
      reply({ error: { code: -32601, message: `Unknown broker method: ${method}` } });
    } catch (err) {
      if (!reqAbort.signal.aborted) {
        if (method === "state/ocr") {
          reply({ result: ocrFailure("OCR_FAILED") });
          return;
        }
        if (method === "state/verify") {
          reply({ result: buildVerifyInternalError() });
          return;
        }
        reply({
          error: {
            code: -32000,
            message: err instanceof Error ? err.message : String(err),
          },
        });
      }
    } finally {
      connCtx.inFlightRequests.delete(reqKey);
      connCtx.connAbort.signal.removeEventListener("abort", onConnAbort);
    }
  }

  async #probeLiveSocket(socketPath) {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (alive) => {
        if (settled) return;
        settled = true;
        try {
          probe.destroy();
        } catch {}
        resolve(alive);
      };
      const probe = net.createConnection(socketPath);
      const timer = setTimeout(() => finish(false), 350);
      timer.unref?.();
      probe.once("connect", () => {
        clearTimeout(timer);
        finish(true);
      });
      probe.once("error", () => {
        clearTimeout(timer);
        finish(false);
      });
    });
  }

  async #probeRpcHealthy(socketPath, timeoutMs = 400) {
    return new Promise((resolve) => {
      let settled = false;
      let buf = "";
      const finish = (ok) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          probe.destroy();
        } catch {}
        resolve(ok);
      };
      const probe = net.createConnection(socketPath);
      probe.setEncoding("utf8");
      const timer = setTimeout(() => finish(false), timeoutMs);
      timer.unref?.();
      probe.once("connect", () => {
        try {
          probe.write('{"jsonrpc":"2.0","id":1,"method":"ping","params":{}}\n');
        } catch {
          finish(false);
        }
      });
      probe.on("data", (chunk) => {
        buf += chunk;
        const nl = buf.indexOf("\n");
        if (nl >= 0) {
          try {
            const msg = JSON.parse(buf.slice(0, nl));
            finish(Boolean(msg?.result?.ok));
          } catch {
            finish(false);
          }
        }
      });
      probe.once("error", () => finish(false));
      probe.once("close", () => finish(false));
    });
  }

  async #reclaimStaleSocketOwner() {
    if (!this.reclaimStaleOwner || !this.infoPath || !existsSync(this.infoPath)) return false;
    let info;
    try {
      info = JSON.parse(readFileSync(this.infoPath, "utf8"));
    } catch {
      return false;
    }
    const oldPid = Number(info?.pid);
    if (!Number.isInteger(oldPid) || oldPid <= 0 || oldPid === process.pid) return false;
    if (info?.socketPath !== this.socketPath) return false;

    try {
      const { stdout } = await execFileAsync("/bin/ps", ["-p", String(oldPid), "-o", "command="], {
        timeout: 2000,
      });
      if (!String(stdout || "").includes("broker-sidecar.mjs")) {
        return false;
      }
    } catch {
      return false;
    }

    const oldHostPid = Number(info?.hostParentPid || 0);
    if (
      info?.standalone !== true &&
      oldHostPid > 0 &&
      oldHostPid !== process.ppid &&
      oldHostPid !== process.pid &&
      isProcessAlive(oldHostPid)
    ) {
      const healthy = await this.#probeRpcHealthy(this.socketPath, 400);
      if (healthy) {
        return false;
      }
    }

    try {
      process.kill(oldPid, "SIGTERM");
    } catch (err) {
      if (err?.code !== "ESRCH") return false;
    }

    const waitUntilFree = async (maxMs, requireDeadPid = true) => {
      const deadline = Date.now() + maxMs;
      while (true) {
        const socketFree = !existsSync(this.socketPath) || !(await this.#probeLiveSocket(this.socketPath));
        const pidDead = !isProcessAlive(oldPid);
        if (socketFree && (!requireDeadPid || pidDead)) {
          return true;
        }
        if (Date.now() >= deadline) {
          return false;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
    };

    if (await waitUntilFree(3000, true)) {
      return true;
    }
    try {
      process.kill(oldPid, "SIGKILL");
    } catch (err) {
      if (err?.code !== "ESRCH") return false;
    }
    return await waitUntilFree(300, false);
  }

  async start() {
    this.#closing = false;
    mkdirSync(path.dirname(this.socketPath), { recursive: true, mode: 0o700 });
    if (existsSync(this.socketPath)) {
      let liveOwner = await this.#probeLiveSocket(this.socketPath);
      if (liveOwner && this.reclaimStaleOwner) {
        const reclaimed = await this.#reclaimStaleSocketOwner();
        if (reclaimed) {
          liveOwner = existsSync(this.socketPath) ? await this.#probeLiveSocket(this.socketPath) : false;
        }
      }
      if (liveOwner) {
        throw new Error(`Another ComputerUseBrokerServer is already listening on ${this.socketPath}`);
      }
      try {
        rmSync(this.socketPath, { force: true });
      } catch {}
    }

    this.socketServer = net.createServer((conn) => this.#handleSocketConnection(conn));
    try {
      await new Promise((resolve, reject) => {
        const onListenErr = (err) => reject(err);
        this.socketServer.once("error", onListenErr);
        this.socketServer.listen(this.socketPath, () => {
          this.socketServer?.removeListener("error", onListenErr);
          this.#ownsBoundSocket = true;
          try {
            chmodSync(this.socketPath, 0o600);
            this.#boundSocketInode = statSync(this.socketPath).ino;
          } catch {}
          resolve();
        });
      });

      await this.webAdapter.start();
    } catch (err) {
      await this.close().catch(() => {});
      throw err;
    }
    if (this.desktopHelperClient && typeof this.desktopHelperClient.start === "function") {
      void this.desktopHelperClient
        .start()
        .then(() => {
          this.#syncTrustedAutomationPids();
        })
        .catch(() => {});
    }

    if (this.infoPath) {
      try {
        mkdirSync(path.dirname(this.infoPath), { recursive: true, mode: 0o700 });
        writeFileSync(
          this.infoPath,
          JSON.stringify(
            {
              pid: process.pid,
              hostParentPid: process.env.ANTIGRAVITY_SIDECAR_WEB_PORT ? process.ppid : null,
              standalone: !process.env.ANTIGRAVITY_SIDECAR_WEB_PORT,
              brokerBootId: this.brokerBootId,
              webPort: this.webPort,
              socketPath: this.socketPath,
              startedAt: new Date().toISOString(),
            },
            null,
            2
          ),
          { mode: 0o600 }
        );
      } catch {}
    }

    console.log(`[sidecar] listening on ${BIND_HOST}:${this.webPort}`);
    console.log(
      `[computer-use-preview] broker listening on http://${BIND_HOST}:${this.webPort} and ${this.socketPath}`
    );
    return { webPort: this.webPort, socketPath: this.socketPath };
  }

  async close() {
    this.#closing = true;
    const serverRef = this.socketServer;
    this.socketServer = null;
    const serverClosePromise = serverRef
      ? new Promise((resolve) => serverRef.close(() => resolve()))
      : Promise.resolve();

    for (const sock of this.socketClients) {
      try {
        sock.destroy();
      } catch {}
    }
    this.socketClients.clear();

    this.focusPolicyGuard.close();
    if (this.previewStreamManager && typeof this.previewStreamManager.closeAll === "function") {
      await this.previewStreamManager.closeAll().catch(() => {});
    }
    if (this.replManager && typeof this.replManager.closeAll === "function") {
      await this.replManager.closeAll().catch(() => {});
    }
    if (this.desktopHelperClient && typeof this.desktopHelperClient.close === "function") {
      await this.desktopHelperClient.close().catch(() => {});
    }
    await this.webAdapter.close();

    for (const sock of this.socketClients) {
      try {
        sock.destroy();
      } catch {}
    }
    this.socketClients.clear();

    await this.registry.flushPendingBinds().catch(() => null);

    this.actionPeer.close();
    this.streamPeer.close();
    if (this.axBridge && typeof this.axBridge.close === "function") {
      await this.axBridge.close().catch(() => {});
    }

    await serverClosePromise;
    if (this.#ownsBoundSocket) {
      try {
        if (existsSync(this.socketPath)) {
          const currentIno = statSync(this.socketPath).ino;
          if (!this.#boundSocketInode || currentIno === this.#boundSocketInode) {
            rmSync(this.socketPath, { force: true });
          }
        }
      } catch {}
      this.#ownsBoundSocket = false;
      this.#boundSocketInode = null;
    }
  }
}

if (isMainModule(import.meta.url)) {
  const server = new ComputerUseBrokerServer({
    reclaimStaleOwner: Boolean(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT),
  });
  server.start().catch((err) => {
    console.error("[computer-use-preview] fatal startup error:", err);
    process.exit(1);
  });

  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    const forceTimer = setTimeout(() => process.exit(0), 5000);
    forceTimer.unref?.();
    server.close().finally(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
