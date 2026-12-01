import { type PluginSurfaceProps, useRpc, useSettings } from "@getpaseo/plugin/client";
import {
  ScrollView,
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsRow,
  SettingsSection,
  SettingsSwitch,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Text, View } from "react-native";
import {
  cuaOpenPermissionSettingsRpc,
  cuaSettings,
  cuaStatusRpc,
} from "../shared/contracts";

export function ComputerUseSettings({ theme, layout, host }: PluginSurfaceProps) {
  const settings = useSettings(cuaSettings);
  const toast = useToast();
  const getStatus = useRpc(cuaStatusRpc);
  const openPerm = useRpc(cuaOpenPermissionSettingsRpc);

  const statusQuery = useQuery({
    queryKey: ["cua-settings-status", host.id],
    queryFn: () => getStatus({}),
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

  if (settings.status === "loading") {
    return (
      <View
        style={{
          flex: 1,
          padding: layout.compact ? 16 : 24,
          backgroundColor: theme.colors.surface0,
        }}
      >
        <Text style={{ color: theme.colors.foregroundMuted }}>Loading settings...</Text>
      </View>
    );
  }

  if (settings.status !== "ready") {
    return (
      <View
        style={{
          flex: 1,
          padding: layout.compact ? 16 : 24,
          backgroundColor: theme.colors.surface0,
          gap: 12,
        }}
      >
        <Text style={{ color: theme.colors.statusDanger }}>{settings.error}</Text>
      </View>
    );
  }

  const { values, revision } = settings;
  const savePatch = (patch: Partial<typeof values>) => {
    void settings.save({ ...values, ...patch }, revision);
  };

  const snap = statusQuery.data;

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
      contentContainerStyle={{ padding: layout.compact ? 16 : 24, gap: 20 }}
    >
      <SettingsSection title="MCP Auto-Injection">
        <SettingsCard>
          <SettingsSwitch
            label="Inject Background Computer Use MCP Servers"
            hint="Disabled by default to avoid colliding with existing mcp_config.json entries. Enable to attach the local background MCP servers on matching interactive agents."
            value={values.autoInjectMcp}
            onValueChange={(autoInjectMcp) => savePatch({ autoInjectMcp })}
          />
          <SettingsSwitch
            label="Include Sandboxed JS REPL Server"
            hint="Also attach the hardened Seatbelt + JavaScriptCore REPL server alongside structured tools."
            value={values.enableJsRepl}
            disabled={!values.autoInjectMcp}
            onValueChange={(enableJsRepl) => savePatch({ enableJsRepl })}
          />
          <SettingsInput
            label="Target Providers"
            hint="Comma-separated Paseo provider IDs (e.g. claude,codex,opencode)."
            initialValue={values.enabledProviders}
            disabled={!values.autoInjectMcp}
            placeholder="claude,codex,opencode"
            onChangeText={(enabledProviders) => savePatch({ enabledProviders })}
          />
          <SettingsInput
            label="MCP Server Name Prefix"
            hint="Prefix for injected MCP servers (default: bg-cua -> bg-cua & bg-cua-js)."
            initialValue={values.mcpServerPrefix}
            disabled={!values.autoInjectMcp}
            placeholder="bg-cua"
            onChangeText={(mcpServerPrefix) => savePatch({ mcpServerPrefix })}
          />
          <SettingsInput
            label="Runtime Directory (Optional)"
            hint="Leave blank to auto-detect ~/.gemini/codex-style-computer-use or the cloned plugin repository."
            initialValue={values.runtimeDir}
            placeholder="~/.gemini/codex-style-computer-use"
            onChangeText={(runtimeDir) => savePatch({ runtimeDir })}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="Host Status & macOS Permissions">
        <SettingsCard>
          <SettingsRow
            label="Detected Runtime"
            hint={snap?.runtimeDir || "Not detected yet"}
          />
          <SettingsRow
            label="Broker & Takeover Mode"
            hint={
              snap
                ? `${snap.brokerRunning ? "Running" : "Stopped"} · ${snap.takeoverMode}${snap.permissions.hostAppName ? ` · Host: ${snap.permissions.hostAppName}` : ""}`
                : "Checking..."
            }
          />
          <SettingsAction
            label="Accessibility (macOS)"
            hint="Required for Paseo.app, Open Computer Use.app, and CUADesktopHelper.app."
            actionLabel="Open Settings"
            disabled={snap?.supported === false || permMutation.isPending}
            onPress={() => permMutation.mutate("accessibility")}
          />
          <SettingsAction
            label="Screen Recording (macOS)"
            hint="Required for background screenshots and H.264 live mini-window streaming."
            actionLabel="Open Settings"
            disabled={snap?.supported === false || permMutation.isPending}
            onPress={() => permMutation.mutate("screenRecording")}
          />
          <SettingsAction
            label="Input Monitoring (macOS)"
            hint="Required for CUADesktopHelper.app enhanced human takeover and emergency stop hotkey."
            actionLabel="Open Settings"
            disabled={snap?.supported === false || permMutation.isPending}
            onPress={() => permMutation.mutate("inputMonitoring")}
          />
        </SettingsCard>
      </SettingsSection>
    </ScrollView>
  );
}
