import {
  type PluginAgentPanelProps,
  openExternalUrl,
  useRpc,
} from "@getpaseo/plugin/client";
import { DocumentFrame, Icon, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo } from "react";
import { Pressable, Text, View } from "react-native";
import {
  cuaOpenPermissionSettingsRpc,
  cuaStartBrokerRpc,
  cuaStatusRpc,
  cuaTogglePauseRpc,
} from "../shared/contracts";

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

export function ComputerUsePanel({
  theme,
  layout,
  host,
  workspaceId,
  params,
  navigation,
}: PluginAgentPanelProps) {
  const agentId = params.agentId;
  const toast = useToast();
  const queryClient = useQueryClient();
  const getStatus = useRpc(cuaStatusRpc);
  const startBroker = useRpc(cuaStartBrokerRpc);
  const togglePause = useRpc(cuaTogglePauseRpc);
  const openPerm = useRpc(cuaOpenPermissionSettingsRpc);

  const statusQuery = useQuery({
    queryKey: ["cua-status", host.id, agentId],
    queryFn: () => getStatus({ agentId }),
    refetchInterval: 4000,
  });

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
        backgroundColor: theme.colors.surface0,
      },
      header: {
        padding: layout.compact ? 12 : 16,
        borderBottomWidth: 1,
        borderBottomColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        gap: 10,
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
      frameWrap: {
        flex: 1,
        minHeight: 360,
        backgroundColor: theme.colors.surface0,
      },
      card: {
        margin: layout.compact ? 12 : 16,
        padding: 16,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        gap: 10,
      },
    }),
    [theme, layout.compact],
  );

  const data = statusQuery.data;

  const handleOpenLiveUrl = async () => {
    const url = data?.liveViewUrl;
    if (!url) return;
    if (navigation?.openBrowser) {
      navigation.openBrowser({ url, workspaceId, serverId: host.id });
      return;
    }
    try {
      await openExternalUrl(url);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  };

  const statusColor = !data?.supported
    ? theme.colors.foregroundMuted
    : !data?.brokerRunning
      ? theme.colors.statusWarning
      : data.paused
        ? theme.colors.statusDanger
        : theme.colors.statusSuccess;

  const statusLabel = !data
    ? "Checking broker..."
    : !data.supported
      ? `Unsupported host (${data.platform})`
      : !data.brokerRunning
        ? "Broker stopped"
        : data.paused
          ? "Paused by user"
          : `Live · ${data.takeoverMode}`;

  return (
    <View style={styles.root}>
      <View style={styles.header}>
        <View style={styles.row}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <View
              style={{
                width: 9,
                height: 9,
                borderRadius: 5,
                backgroundColor: statusColor,
              }}
            />
            <View>
              <Text style={styles.title}>Background Computer Use</Text>
              <Text style={styles.subtitle}>
                {statusLabel}
                {data?.activeApp
                  ? ` · ${data.windowTitle ? `${data.windowTitle} (${data.activeApp})` : data.activeApp}`
                  : ""}
              </Text>
            </View>
          </View>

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

            {data?.liveViewUrl ? (
              <Pressable
                accessibilityRole="button"
                onPress={() => void handleOpenLiveUrl()}
                style={styles.btn}
              >
                <Icon name="ExternalLink" size={14} color={theme.colors.foreground} />
                <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>Open Window</Text>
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
      </View>

      {data?.brokerRunning && data.liveViewUrl ? (
        <View style={styles.frameWrap}>
          <DocumentFrame url={data.liveViewUrl} testID="cua-live-frame" />
        </View>
      ) : (
        <ScrollView style={{ flex: 1 }}>
          <View style={styles.card}>
            <Text style={styles.title}>
              {data?.supported === false
                ? "macOS Host Required"
                : data?.runtimeFound === false
                  ? "Runtime Not Found"
                  : "Live Mini-Window Standby"}
            </Text>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13, lineHeight: 20 }}>
              {data?.error ||
                "Start the local broker or run a Computer Use tool call in this agent session. This panel renders an isolated preview scoped to this agent so concurrent chats never cross frames."}
            </Text>
            {data?.previewScope ? (
              <Text style={styles.subtitle}>Session scope: {data.previewScope}</Text>
            ) : null}
          </View>
        </ScrollView>
      )}
    </View>
  );
}
