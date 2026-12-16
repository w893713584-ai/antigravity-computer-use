import { type PluginAgentPanelProps, useRpc } from "@getpaseo/plugin/client";
import { Icon, Loading, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import {
  cuaOpenPermissionSettingsRpc,
  cuaStartBrokerRpc,
  cuaStatusRpc,
  cuaTogglePauseRpc,
} from "../shared/contracts";
import { buildPreviewScope } from "../shared/link-parser";
import {
  type LivePreviewDiagnostic,
  type LivePreviewHandle,
  mountLivePreviewIframe,
} from "./web";

function PermissionPill({
  label,
  granted,
  theme,
  onPress,
}: {
  label: string;
  granted: boolean | null;
  theme: PluginAgentPanelProps["theme"];
  onPress: () => void;
}) {
  const dotColor =
    granted === true
      ? theme.colors.statusSuccess
      : granted === false
        ? theme.colors.statusDanger
        : theme.colors.foregroundMuted;
  return (
    <Pressable
      accessibilityRole="button"
      onPress={onPress}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        paddingHorizontal: 10,
        paddingVertical: 6,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface2,
      }}
    >
      <View
        style={{
          width: 8,
          height: 8,
          borderRadius: 4,
          backgroundColor: dotColor,
        }}
      />
      <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>
        {label}: {granted === true ? "OK" : granted === false ? "Missing" : "Unknown"}
      </Text>
    </Pressable>
  );
}

function WebLiveFrame({
  url,
  expectedScope,
  retryNonce,
  background,
  onError,
  onDiagnostic,
}: {
  url: string;
  expectedScope: string;
  retryNonce: number;
  background: string;
  onError: (message: string) => void;
  onDiagnostic: (diagnostic: LivePreviewDiagnostic | null) => void;
}) {
  const containerRef = useRef<View>(null);
  const handleRef = useRef<LivePreviewHandle | null>(null);
  const bgRef = useRef(background);
  bgRef.current = background;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;
  const onDiagRef = useRef(onDiagnostic);
  onDiagRef.current = onDiagnostic;

  useLayoutEffect(() => {
    const handle = mountLivePreviewIframe(
      containerRef.current,
      url,
      bgRef.current,
      expectedScope,
      {
        onError: (msg) => onErrorRef.current(msg),
        onDiagnostic: (diag) => onDiagRef.current(diag),
      },
    );
    handleRef.current = handle;
    return () => {
      handle?.destroy();
      handleRef.current = null;
    };
  }, [url, expectedScope, retryNonce]);

  useEffect(() => {
    handleRef.current?.setBackground(background);
  }, [background]);

  return (
    <View
      ref={containerRef}
      style={{ flex: 1, minHeight: 0, backgroundColor: background }}
      testID="cua-live-frame"
    />
  );
}

export function ComputerUsePanel({
  theme,
  layout,
  host,
  params,
}: PluginAgentPanelProps) {
  const agentId = params.agentId;
  const expectedScope = buildPreviewScope(agentId);
  const toast = useToast();
  const queryClient = useQueryClient();
  const getStatus = useRpc(cuaStatusRpc);
  const startBroker = useRpc(cuaStartBrokerRpc);
  const togglePause = useRpc(cuaTogglePauseRpc);
  const openPerm = useRpc(cuaOpenPermissionSettingsRpc);
  const [frameError, setFrameError] = useState<string | null>(null);
  const [frameDiagnostic, setFrameDiagnostic] = useState<LivePreviewDiagnostic | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);

  const statusQuery = useQuery({
    queryKey: ["cua-status", host.id, agentId],
    queryFn: () => getStatus({ agentId }),
    refetchInterval: 4000,
  });

  const data = statusQuery.data;

  const previewResetKey = `${agentId ?? ""}:${data?.liveViewUrl ?? ""}`;
  const prevPreviewResetKeyRef = useRef(previewResetKey);
  if (prevPreviewResetKeyRef.current !== previewResetKey) {
    prevPreviewResetKeyRef.current = previewResetKey;
    if (frameError !== null) setFrameError(null);
    if (frameDiagnostic !== null) setFrameDiagnostic(null);
  }

  const startMutation = useMutation({
    mutationFn: () => startBroker({ agentId }),
    onSuccess: (res) => {
      if (res.ok) toast.show(res.message, { variant: "success" });
      else toast.error(res.message);
      void queryClient.invalidateQueries({ queryKey: ["cua-status", host.id, agentId] });
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  });

  const pauseMutation = useMutation({
    mutationFn: (nextPaused: boolean) =>
      togglePause({
        paused: nextPaused,
        expectedPauseEpoch: statusQuery.data?.pauseEpoch ?? 0,
      }),
    onSuccess: (res) => {
      if (res.ok) toast.show(res.message, { variant: "info" });
      else toast.error(res.message);
      void queryClient.invalidateQueries({ queryKey: ["cua-status", host.id, agentId] });
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  });

  const permMutation = useMutation({
    mutationFn: (kind: "accessibility" | "screenRecording" | "inputMonitoring") =>
      openPerm({ kind }),
    onSuccess: (res) => {
      if (res.ok) toast.show(res.message, { variant: "info" });
      else toast.error(res.message);
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  });

  const styles = useMemo(
    () => ({
      root: {
        flex: 1,
        minHeight: 0,
        backgroundColor: theme.colors.surface0,
      },
      card: {
        margin: layout.compact ? 12 : 16,
        padding: layout.compact ? 14 : 16,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        gap: 12,
      },
      row: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        gap: 8,
      },
      buttonGroup: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        alignItems: "center" as const,
        gap: 8,
      },
      btn: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 6,
        paddingHorizontal: 10,
        paddingVertical: 6,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface2,
      },
      primaryBtn: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 6,
        paddingHorizontal: 12,
        paddingVertical: 6,
        borderRadius: 6,
        backgroundColor: theme.colors.accent,
      },
      title: {
        color: theme.colors.foreground,
        fontSize: 15,
        fontWeight: "600" as const,
      },
      subtitle: {
        color: theme.colors.foregroundMuted,
        fontSize: 12,
      },
      body: {
        color: theme.colors.foregroundMuted,
        fontSize: 13,
        lineHeight: 20,
      },
    }),
    [theme, layout.compact],
  );

  if (!data && statusQuery.isLoading) {
    return (
      <View style={styles.root}>
        <Loading />
      </View>
    );
  }

  const driftNotice =
    data?.drift &&
    data.drift.code !== "OK" &&
    data.drift.code !== "BROKER_OFFLINE" &&
    data.drift.message
      ? data.drift.message
      : null;

  // Keep the sandboxed iframe mounted during soft diagnostics so late ready/state/frame signals recover automatically.
  if (
    Platform.OS === "web" &&
    expectedScope &&
    data?.brokerRunning &&
    data.liveViewUrl &&
    !data.error &&
    !frameError
  ) {
    const missingPermKind =
      data.permissions.accessibility === false || data.permissions.helperAccessibility === false
        ? "accessibility"
        : "screenRecording";
    return (
      <View style={styles.root}>
        {driftNotice ? (
          <View
            testID="cua-drift-notice"
            style={{
              paddingHorizontal: 12,
              paddingVertical: 6,
              borderBottomWidth: 1,
              borderBottomColor: theme.colors.border,
              backgroundColor: theme.colors.surface1,
            }}
          >
            <Text
              numberOfLines={1}
              style={{ color: theme.colors.statusWarning, fontSize: 11 }}
            >
              {driftNotice}
            </Text>
          </View>
        ) : null}
        {frameDiagnostic ? (
          <View
            testID="cua-live-diagnostic"
            style={{
              flexDirection: "row",
              flexWrap: "wrap",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              paddingHorizontal: 12,
              paddingVertical: 8,
              borderBottomWidth: 1,
              borderBottomColor: theme.colors.border,
              backgroundColor: theme.colors.surface1,
            }}
          >
            <Text style={{ color: theme.colors.foreground, fontSize: 12, flexShrink: 1 }}>
              {frameDiagnostic.message}
            </Text>
            <View style={styles.buttonGroup}>
              <Pressable
                accessibilityRole="button"
                onPress={() => {
                  setFrameDiagnostic(null);
                  setRetryNonce((n) => n + 1);
                  void statusQuery.refetch();
                }}
                style={styles.primaryBtn}
              >
                <Icon name="RotateCw" size={13} color={theme.colors.accentForeground} />
                <Text
                  style={{
                    color: theme.colors.accentForeground,
                    fontSize: 12,
                    fontWeight: "600",
                  }}
                >
                  Retry
                </Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                disabled={permMutation.isPending}
                onPress={() => permMutation.mutate(missingPermKind)}
                style={styles.btn}
              >
                <Icon name="Shield" size={13} color={theme.colors.foreground} />
                <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>Check Permissions</Text>
              </Pressable>
            </View>
          </View>
        ) : null}
        <WebLiveFrame
          url={data.liveViewUrl}
          expectedScope={expectedScope}
          retryNonce={retryNonce}
          background={theme.colors.surface0}
          onError={setFrameError}
          onDiagnostic={setFrameDiagnostic}
        />
      </View>
    );
  }

  const statusColor = !data?.supported
    ? theme.colors.foregroundMuted
    : !data?.brokerRunning
      ? theme.colors.statusWarning
      : data.paused
        ? theme.colors.statusDanger
        : theme.colors.statusSuccess;

  const heading = !data
    ? "Checking broker..."
    : data.supported === false
      ? "macOS Host Required"
      : data.runtimeFound === false
        ? "Runtime Not Found"
        : frameError || data.error || !expectedScope
          ? "Live Mini-Window Unavailable"
          : data.brokerRunning
            ? "Desktop Preview Available on Web"
            : "Live Mini-Window Standby";

  const detail =
    frameError ||
    data?.error ||
    (!expectedScope
      ? "Missing or invalid Paseo agent session scope; isolated live preview is unavailable."
      : null) ||
    (data?.brokerRunning
      ? "The interactive live mini-window renders on Paseo Desktop and Web. You can still pause or resume background automation here."
      : "Start the local broker or run a Computer Use tool call in this agent session. This panel renders an isolated preview scoped to this agent so concurrent chats never cross frames.");

  return (
    <ScrollView style={styles.root}>
      <View style={styles.card}>
        <View style={styles.row}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexShrink: 1 }}>
            <View
              style={{
                width: 9,
                height: 9,
                borderRadius: 5,
                backgroundColor: statusColor,
              }}
            />
            <View style={{ flexShrink: 1 }}>
              <Text style={styles.title}>{heading}</Text>
              {data?.activeApp ? (
                <Text style={styles.subtitle}>
                  {data.windowTitle ? `${data.windowTitle} (${data.activeApp})` : data.activeApp}
                </Text>
              ) : null}
            </View>
          </View>
        </View>

        <Text style={styles.body}>{detail}</Text>

        {driftNotice ? (
          <Text
            testID="cua-drift-notice"
            numberOfLines={1}
            style={{ color: theme.colors.statusWarning, fontSize: 12 }}
          >
            {driftNotice}
          </Text>
        ) : null}

        <View style={styles.buttonGroup}>
          {data?.supported && !data.brokerRunning ? (
            <Pressable
              accessibilityRole="button"
              disabled={startMutation.isPending}
              onPress={() => startMutation.mutate()}
              style={styles.primaryBtn}
            >
              <Icon name="Play" size={14} color={theme.colors.accentForeground} />
              <Text style={{ color: theme.colors.accentForeground, fontSize: 12, fontWeight: "600" }}>
                {startMutation.isPending ? "Starting..." : "Start Broker"}
              </Text>
            </Pressable>
          ) : null}

          {frameError ? (
            <Pressable
              accessibilityRole="button"
              onPress={() => {
                setFrameError(null);
                setRetryNonce((n) => n + 1);
                void statusQuery.refetch();
              }}
              style={styles.primaryBtn}
            >
              <Icon name="RotateCw" size={14} color={theme.colors.accentForeground} />
              <Text style={{ color: theme.colors.accentForeground, fontSize: 12, fontWeight: "600" }}>
                Retry
              </Text>
            </Pressable>
          ) : null}

          {data?.brokerRunning ? (
            <Pressable
              accessibilityRole="button"
              disabled={pauseMutation.isPending}
              onPress={() => pauseMutation.mutate(!data.paused)}
              style={styles.btn}
            >
              <Icon
                name={data.paused ? "Play" : "Pause"}
                size={14}
                color={theme.colors.foreground}
              />
              <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>
                {data.paused ? "Resume AI" : "Pause AI"}
              </Text>
            </Pressable>
          ) : null}

          <Pressable
            accessibilityRole="button"
            onPress={() => void statusQuery.refetch()}
            style={styles.btn}
          >
            <Icon name="RefreshCw" size={14} color={theme.colors.foreground} />
            <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>Refresh</Text>
          </Pressable>
        </View>

        {data?.brokerRunning ? (
          <View style={styles.buttonGroup}>
            <PermissionPill
              label="Accessibility"
              granted={
                data.permissions.accessibility === true &&
                data.permissions.helperAccessibility !== false
              }
              theme={theme}
              onPress={() => permMutation.mutate("accessibility")}
            />
            <PermissionPill
              label="Screen Recording"
              granted={
                data.permissions.screenRecording === true &&
                data.permissions.helperScreenRecording !== false
              }
              theme={theme}
              onPress={() => permMutation.mutate("screenRecording")}
            />
            <PermissionPill
              label="Input Monitoring"
              granted={data.permissions.helperInputMonitoring}
              theme={theme}
              onPress={() => permMutation.mutate("inputMonitoring")}
            />
          </View>
        ) : null}

        {data?.previewScope ? (
          <Text style={styles.subtitle}>Session scope: {data.previewScope}</Text>
        ) : null}
      </View>
    </ScrollView>
  );
}
