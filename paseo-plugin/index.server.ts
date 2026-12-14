import { existsSync } from "node:fs";
import path from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  buildPreviewScope,
  getBrokerStatusSnapshot,
  openPermissionPane,
  resolveRuntimeDir,
  resolveStableNodeExecPath,
  startBrokerIfNeeded,
  toggleBrokerPause,
} from "./server/broker";
import {
  cuaOpenPermissionSettingsRpc,
  cuaSettings,
  cuaStartBrokerRpc,
  cuaStatusRpc,
  cuaTogglePauseRpc,
} from "./shared/contracts";

function parseProviderList(raw: string): Set<string> {
  return new Set(
    raw
      .split(/[\s,;]+/u)
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );
}

function sanitizeServerPrefix(raw: string): string {
  const cleaned = raw.trim().toLowerCase().replace(/[^a-z0-9_-]+/gu, "-");
  return cleaned || "bg-cua";
}

export default function contribute(server: PluginServerContext) {
  const settingsStore = server.registerSettings(cuaSettings);

  async function readSettingsValues() {
    const state = await settingsStore.read();
    if (state.status === "ready") {
      return state.values;
    }
    return cuaSettings.schema.parse({});
  }

  server.handle(cuaStatusRpc, async ({ agentId }) => {
    const values = await readSettingsValues();
    return getBrokerStatusSnapshot({
      agentId,
      configuredRuntimeDir: values.runtimeDir,
    });
  });

  server.handle(cuaStartBrokerRpc, async ({ agentId }) => {
    const values = await readSettingsValues();
    return startBrokerIfNeeded({
      agentId,
      configuredRuntimeDir: values.runtimeDir,
    });
  });

  server.handle(cuaTogglePauseRpc, async ({ paused, expectedPauseEpoch }) => {
    return toggleBrokerPause(paused, expectedPauseEpoch);
  });

  server.handle(cuaOpenPermissionSettingsRpc, async ({ kind }) => {
    return openPermissionPane(kind);
  });

  const removeHook = server.addHook("agent.open.before", async ({ request }) => {
    if (process.platform !== "darwin") return;
    if (request.purpose !== "interactive" || request.background) return;

    const values = await readSettingsValues();
    if (!values.autoInjectMcp) return;

    const allowedProviders = parseProviderList(values.enabledProviders);
    if (!allowedProviders.has(request.provider.toLowerCase())) return;

    // Same fail-closed resolver as manual start: only an empty setting permits discovery.
    const runtimeDir = resolveRuntimeDir(values.runtimeDir);
    if (!runtimeDir) return;

    const mcpServerPath = path.join(runtimeDir, "src", "mcp-server.mjs");
    const replServerPath = path.join(runtimeDir, "src", "mcp-repl-server.mjs");

    const nodeBin = resolveStableNodeExecPath();
    const prefix = sanitizeServerPrefix(values.mcpServerPrefix);
    const previewScope = buildPreviewScope(request.agentId);
    const sharedEnv: Record<string, string> = {
      AGY_CUA_HOST: "paseo",
      ...(previewScope ? { AGY_CUA_PREVIEW_SCOPE: previewScope } : {}),
    };

    const nextMcpServers = {
      ...request.mcpServers,
      [prefix]: {
        type: "stdio" as const,
        command: nodeBin,
        args: [mcpServerPath],
        env: sharedEnv,
      },
      ...(values.enableJsRepl && existsSync(replServerPath)
        ? {
            [`${prefix}-js`]: {
              type: "stdio" as const,
              command: nodeBin,
              args: [replServerPath],
              env: sharedEnv,
            },
          }
        : {}),
    };

    const guidance = [
      "Background Computer Use rules (Paseo):",
      "- On the first turn where you use background Computer Use tools, include the local HTTP live mini-window link returned by the tool once in your reply (never emit `sidecar://` links in Paseo).",
      "- Keep target windows in the background without stealing focus: never call AppleScript `activate`, `open -a` without `-g`, or `Raise` unless explicitly requested by the user.",
    ].join("\n");

    return {
      ...request,
      mcpServers: nextMcpServers,
      appendSystemPrompt: [...(request.appendSystemPrompt ?? []), guidance],
    };
  });

  return () => {
    removeHook();
  };
}
