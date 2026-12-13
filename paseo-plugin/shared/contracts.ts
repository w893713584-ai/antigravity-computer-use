import { defineRpc, defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const cuaSettings = defineSettings({
  id: "settings",
  scope: "host",
  version: 1,
  schema: z.object({
    autoInjectMcp: z.boolean().default(false),
    enableJsRepl: z.boolean().default(true),
    enabledProviders: z.string().default("claude,codex,opencode"),
    mcpServerPrefix: z.string().default("bg-cua"),
    runtimeDir: z.string().default(""),
  }),
});

export const permissionKindSchema = z.enum([
  "accessibility",
  "screenRecording",
  "inputMonitoring",
]);

export const cuaDriftCodeSchema = z.enum([
  "OK",
  "SOURCE_INSTALL_DRIFT",
  "RUNTIME_DIR_MISMATCH",
  "BROKER_RESTART_REQUIRED",
  "LEGACY_BROKER",
  "BROKER_OFFLINE",
  "HELPER_SIGNATURE_INVALID",
  "UNKNOWN",
]);

export const cuaStatusRpc = defineRpc({
  name: "cua.status",
  input: z.object({
    agentId: z.string().optional(),
  }),
  output: z.object({
    platform: z.string(),
    supported: z.boolean(),
    runtimeDir: z.string().nullable(),
    runtimeFound: z.boolean(),
    brokerRunning: z.boolean(),
    webPort: z.number().nullable(),
    liveViewUrl: z.string().nullable(),
    previewScope: z.string().nullable(),
    activeApp: z.string().nullable(),
    windowTitle: z.string().nullable(),
    paused: z.boolean(),
    pauseEpoch: z.number(),
    takeoverMode: z.string(),
    permissions: z.object({
      accessibility: z.boolean().nullable(),
      screenRecording: z.boolean().nullable(),
      helperAccessibility: z.boolean().nullable(),
      helperScreenRecording: z.boolean().nullable(),
      helperInputMonitoring: z.boolean().nullable(),
      hostAppName: z.string().nullable(),
    }),
    drift: z.object({
      code: cuaDriftCodeSchema,
      message: z.string().nullable(),
    }),
    error: z.string().nullable(),
  }),
});

export const cuaStartBrokerRpc = defineRpc({
  name: "cua.start-broker",
  input: z.object({
    agentId: z.string().optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    liveViewUrl: z.string().nullable(),
    message: z.string(),
  }),
});

export const cuaTogglePauseRpc = defineRpc({
  name: "cua.toggle-pause",
  input: z.object({
    paused: z.boolean(),
    expectedPauseEpoch: z.number().optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    paused: z.boolean(),
    message: z.string(),
  }),
});

export const cuaOpenPermissionSettingsRpc = defineRpc({
  name: "cua.open-permission-settings",
  input: z.object({
    kind: permissionKindSchema,
  }),
  output: z.object({
    ok: z.boolean(),
    message: z.string(),
  }),
});
